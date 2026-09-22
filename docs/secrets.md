# Secrets

Credentials Boop needs and where they live. See also
[deployment.md](./deployment.md), [receiver.md](./receiver.md#configuration).

## Inventory

| Secret | Format | Where stored | Where consumed |
|---|---|---|---|
| `webhook-secret` | opaque string | OpenBao `secret/dev-tools/boop` | Receiver (legacy-path HMAC verify + migration-window fallback) + GitHub App config. Per-tenant Apps carry their own KMS-encrypted secret in the tenants row. |
| `app-id` | integer | OpenBao `secret/dev-tools/boop` | Receiver + runner (env `GITHUB_APP_ID`) |
| `installation-id` | integer | OpenBao `secret/dev-tools/boop` | Nothing consumes it from the Secret today. The receiver no longer reads `GITHUB_APP_INSTALLATION_ID`; the review Job's value comes from the webhook delivery (`X-GitHub-Installation-ID`/body) via `jobbuilder.go`. |
| `private-key` | PEM (PKCS#1 RSA) | OpenBao `secret/dev-tools/boop` | Receiver + runner (env `GITHUB_APP_PRIVATE_KEY`) |
| `openrouter-api-key` | opaque string | OpenBao `secret/dev-tools/boop` | Runner (mounted 0400 file, env `BOOP_OPENROUTER_API_KEY_PATH`) |
| `runner-token` | opaque string (32-byte hex recommended) | OpenBao `secret/dev-tools/boop` | Gates `POST /api/runs/{id}/rerun` only (env `RUNNER_TOKEN`). Deprecated (BOOP-288 D2): kept for the 289e deprecation window; the `/webhook/legacy` cutover (BOOP-241e) retires it. The old `BOOP_DASHBOARD_TOKEN` receiver alias went away with the Go dashboard. |
| `boop-db-url` | Postgres DSN (`postgres://user:pass@host:5432/db?sslmode=disable`) | OpenBao → `boop-secrets` key `boop-db-url` (BOOP-290e) | The receiver's data layer. The init container probes it before boot; the in-cluster option is `chart/boop-db`. Rotate with a Postgres-side credential change + receiver restart. |
| `job-token-secret` | opaque string (32-byte hex recommended) | OpenBao `secret/dev-tools/boop` → `boop-secrets` key `BOOP_JOB_TOKEN_SECRET` (deployment.yaml:182-187) | Receiver mints per-Job HMAC tokens from it; those tokens gate every runner instrumentation POST. |

The GitHub App login (`BoopPr[bot]`) is **not** a secret; it is
hard-coded in the receiver Deployment as `BOT_LOGIN`.

The runner POST endpoints no longer use `RUNNER_TOKEN` directly.
The receiver mints a per-Job HMAC token from `BOOP_JOB_TOKEN_SECRET`,
scoped to `BOOP_JOB_NAME` and expiring at the Job's
`activeDeadlineSeconds` + grace; the runner carries it as
`BOOP_DASHBOARD_TOKEN` in the Job env (the per-Job token's env name on the runner side; the receiver-side alias is gone since BOOP-288). Generate both secrets once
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
  ├─ runner-token           → K8s Secret key RUNNER_TOKEN (deprecated; rerun gate only)
  └─ job-token-secret       → K8s Secret key BOOP_JOB_TOKEN_SECRET
```

### Boot-required env the manifests must supply

The receiver exits(1) at boot without these (main.go:202-216):

- `BOOP_JOB_TOKEN_SECRET` — wired: `boop-secrets` key of the same
  name (deployment.yaml:182-187).
- `BOOP_SESSION_JWT_SECRET` — HS256 secret for session JWTs
  (BOOP-241/250). Wired: `boop-secrets` key of the same
  name (deployment.yaml) and the ExternalSecret in the cluster repo
  (homelab-infra `apps/dev-tools/boop`), populated from the
  `session-jwt-secret` OpenBao key.
- `BOOP_PLATFORM_ADMIN_IDS` — comma-separated GitHub user IDs;
  unset = `/api/admin/*` 403s every caller (warned at boot).

### Admin SSO surface (BOOP-279)

The platform-admin SSO flow adds three secrets of its own.
They follow the same OpenBao → ESO → `boop-secrets` path as
the session secret:

- `BOOP_ADMIN_SESSION_JWT_SECRET` — HS256 secret for the
  `boop_admin_session` cookie (BOOP-279a). Deliberately a
  DIFFERENT key from `BOOP_SESSION_JWT_SECRET`: rotating the
  tenant-session secret must not log platform admins out,
  and an admin token minted under one secret verifies
  nowhere near the other surface. Set it alone and the
  admin API gate works (the RequireSession fallback); the
  login route additionally needs the issuer.
- `BOOP_ADMIN_OIDC_ISSUER` + `BOOP_ADMIN_OIDC_CLIENT_ID` +
  `BOOP_ADMIN_OIDC_CLIENT_SECRET` — the IdP coordinates
  (BOOP-279a). The secret rides the OpenBao
  `admin-oidc-client-secret` key; issuer + client id are
  plain ConfigMap/env values. Unset issuer = the login
  route 503s and the rest of the receiver boots normally.

Precedence note (BOOP-279 D2): the `platform_admins` table
is the admin-SSO surface's source of truth (who may mint a
`boop_admin_session`), while `BOOP_PLATFORM_ADMIN_IDS` stays
the claim-stamp source for the tenant `boop_session` JWTs.
BOOP-287e turns the table into the managed surface
(GET/POST/DELETE `/api/admin/settings/admins`, audited
`admin.grant` / `admin.revoke`) — the env list remains a
BOOTSTRAP OVERRIDE for the tenant-session claim stamp, so
both may be true at once. The rotation-status page
(GET `/api/admin/settings/secret-rotation`, BOOP-287 D8)
reports each platform secret as a SHA-256-prefix
fingerprint — never a secret byte — with `last_rotated`
null where the source cannot know: env-stamped values have
no birthday, and the rotation runbooks below are the
operator record.

### Optional surface

| Var | Source | Purpose |
|---|---|---|
| `BOOP_KMS_PROVIDER` | env | `noop` is the only supported value today: tenant webhook secrets are stored as **plaintext** in the tenants table. |
| `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` | `rustfs-admin` Secret (optional refs, deployment.yaml) | Presign refuses (503) until both are set. |
| `RUSTFS_ENDPOINT` / `RUSTFS_BUCKET` / `RUSTFS_BUCKET_RETENTION_DAYS` | `rustfs-config` ConfigMap / env | Artifact store coordinates. |
| `PUBLIC_API_URL` | deployment.yaml | Advertised public URL; unset = in-cluster only. |
| `BOOP_HOMELAB_TENANT_ID` (+ `_INSTALLATION_ID`, `_DISPLAY_NAME`, `_PLAN`, `_PRIORITY_CLASS`) | env | Homelab tenant seed on a fresh DB; skipped when unset. |
| `BOOP_KEEP_LEGACY_WEBHOOK_SECRET` | env | `=1` keeps the `WEBHOOK_SECRET` fallback for unknown tenants during the migration window. |
| `OPENROUTER_HTTP_REFERER` / `OPENROUTER_APP_TITLE` / `OPENROUTER_APP_CATEGORIES` | `boop-config` ConfigMap | Forwarded to runner Jobs for OpenRouter attribution headers. |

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
4. **Subscribe to events:** `Pull request`, `Issue comment`,
   `Installation`, `Installation repositories`.
5. **Create.** Capture the App ID — it becomes `app-id` (and the
   tenant row's `github_app_id`).
6. **Generate a private key.** Download the `.pem`. That is the
   `private-key` value in OpenBao.
7. **Install the App** on the tenant's org. The install event
   onboards the tenant (BOOP-241); the `installation-id` OpenBao key
   is legacy and nothing consumes it from the Secret today.

After installation, the App is ready to receive webhooks. Test by
opening a PR in any `qubitquilt` repo.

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

| Token | TTL | Where minted | Where used |
|---|---|---|---|
| GitHub App JWT | 10 min | Receiver (Go, `appJWT`), Runner (Node, `jwt.sign`) | App API (mint installation token) |
| GitHub installation token | 1 h | GitHub `/app/installations/{id}/access_tokens` | All Octokit calls in receiver + runner |
| Per-Job `BOOP_DASHBOARD_TOKEN` | `activeDeadlineSeconds` (30 min) + 5 min grace | Receiver (`mintJobToken`, HMAC over `jobName\|deadline`) | Runner instrumentation POSTs, presign trio |
| Session JWT (`boop_session`) | 24 h | Receiver (`auth/session.go:54`), minted by the OAuth callback and the `installation created` flow | Web UI browser session; refresh-on-use <6h remaining |

The receiver caches the installation token in-memory until (expiry − 5
min). The runner re-mints per pod (one token per Job). No cross-pod
sharing; no persistent storage.

The OpenRouter API key is a long-lived secret in OpenBao; it is read by
the runner from `boop-secrets` and passed straight through to the model
provider. OpenRouter does its own rate limiting and per-key accounting.

## Rotation

| Secret | Rotation cadence | Procedure |
|---|---|---|
| `webhook-secret` | on suspicion of leak | OpenBao update + GitHub App webhook config update. Re-deliveries during the gap will fail HMAC verify and return 401. |
| `app-id`, `installation-id` | on App migration | Generate new App; treat as a new install. There is no rotation in place — these are stable per App. |
| `private-key` | on suspicion of leak (yearly recommended) | Generate new key in App settings; revoke old in App settings; update OpenBao. Old key stops working immediately on revoke. |
| `openrouter-api-key` | on suspicion of leak; OpenBao key per environment | Generate in OpenRouter dashboard; update OpenBao. |

### Per-tenant secrets (BOOP-283)

Tenants can also store their own OpenRouter key. The store keeps it in
the `tenant_secrets` table (kind + `enc` blob + `fingerprint` +
`rotated_at` + `updated_by`); the receiver encrypts with the same KMS
envelope the tenant credentials use, and the GET endpoint returns
fingerprints + stamps only — the bytes never leave the store on a read
path. The tenant settings UI generates rotation suggestions locally and
replaces via `PUT /api/tenants/{id}/secrets/openrouter`; every write
audits `secret.update` (visible on the secrets screen and the audit
log). At submit time `submitJob` decrypts the tenant key and rides it
onto the Job as `BOOP_OPENROUTER_API_KEY`; the platform key stays the
fallback when no tenant key is stored, and a KMS decrypt failure at
submit time **refuses the submission** (a 5xx — GitHub redelivers and
the on-demand POST answers 500) rather than silently downgrading the
run to the platform key while the tenant believes BYOK is active.

Known tradeoff: the value rides the Job as a plaintext env Value
until the follow-up moves it to a receiver-held mounted Secret (the
platform key uses a 0400 mounted file today, so the env is a weaker —
but documented, and rotation-reviewed — posture; see the BOOP-335
future-work entry in docs/tickets/README.md).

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
