# BOOP-289: cli — multi-tenancy refactor (OAuth + tenant + role-based commands)

## Goal

Replace the legacy `BOOP_RUNNER_TOKEN`-based auth with a
per-user, per-tenant session model. The CLI becomes the
operator-side companion to the tenant UI: same auth, same RBAC,
same data shape, but text-first and scriptable.

## Status

Landed with the enterprise stack tail (`617a38a`, PR #306). The legacy-token deprecation window this ticket opened ends at BOOP-417's cutover.

This ticket was prompted by the user request to make the CLI
multi-tenant aware. The legacy `BOOP_RUNNER_TOKEN` flow stays
working through the deprecation window — see BOOP-289d.

## Sub-tickets

- 289a: config schema. Replace the `runner_token` /
  `dashboard_token` fields in
  `apps/cli/internal/config/config.go` with:
  - `api_url string` — receiver base URL.
  - `session_file string` — path to the JSON file holding the
    active session (default
    `~/.config/boop/session.json`, mode 0600).
  - `tenant_id string` — the active tenant slug. Empty means
    "not switched yet; commands that need a tenant fail with
    `boop: no active tenant (run \`boop tenant use <slug>\`)`."
  - `tenant_role string` — the cached role for the active
    tenant (`admin` | `member`). The CLI does not enforce
    RBAC server-side, but it skips commands the role can't
    use, so the failure mode is "command not available" rather
    than a 403 surprise.
  - `oauth_client_id string` — the CLI's OAuth client ID.
    Pre-registered as a public client (BOOP-289d).

- 289b: extend `tenants` for the CLI client. New
  migration adding:
  - `allowed_cli_client_ids text[] not null default '{}'`.
    Pre-populated at install time (BOOP-241's
    `installation` webhook handler) with the CLI's
    well-known client ID (`boop-cli`). The CLI's
    `/auth/tenant/<slug>/cli-callback` handler
    (BOOP-289d) verifies the request's client ID is in
    this list. Without this column, the per-tenant App
    has no way to allow-list the CLI separately from the
    web UI's OAuth flow.

- 289c: session storage. Add
  `apps/cli/internal/session/session.go`. The `Session` struct
  holds `{cookie_value, csrf, tenant_id, user_id, role,
  issued_at, expires_at}`. Reads/writes the JSON file with
  mode 0600. On macOS, prefers the Keychain (the
  `BOOP_USE_KEYCHAIN=1` env var opts in); on Linux, prefers
  `secret-service` via D-Bus; falls back to the file on
  either path. The session is short-lived (24h, matching
  the receiver cookie); the CLI refreshes on use via the
  same refresh-on-use path as the cookie.

- 289d: OAuth login flow. Add `boop auth login [slug]`. The
  command:
  1. Computes a CSRF nonce and stores it in a short-lived
     cookie file (`session.csrf`).
  2. Opens the receiver URL
     `https://<api_url>/auth/tenant/<slug>/login?cli=1
     &csrf=<nonce>&redirect=urn:boop:cli-callback` in the
     default browser via `xdg-open` / `open` / `start`.
  3. Starts a loopback HTTP listener on `127.0.0.1:0`
     (random port; the receiver's callback writes the port
     into the redirect URL).
  4. Waits up to 5 minutes for the browser to hit
     `urn:boop:cli-callback?code=<...>&state=<csrf>`.
  5. Exchanges the code at
     `POST /auth/tenant/<slug>/cli-callback` for a session
     JWT (the receiver returns the JWT in the response body,
     not just a cookie).
  6. Stores the JWT in the session file with `tenant_id`,
     `role`, and `expires_at`.
  7. Defaults to "switch into this tenant" unless `--no-switch`
     is set.

  The receiver-side handler
  `apps/receiver/internal/auth/cli_callback.go` is a thin
  wrapper over the existing session mint path
  (BOOP-250b); it returns the JWT in the JSON body instead
  of the cookie so the CLI can read it. Register the CLI's
  OAuth client_id at the per-tenant App's allowed-clients
  list (`tenants.allowed_cli_client_ids text[]`, populated
  at install time).

- 289e: deprecate the legacy token flow. The `--runner-token`
  flag and `BOOP_RUNNER_TOKEN` env var still work for the
  legacy `/api/runs/{id}/*` POSTs (rerun, telemetry, status)
  through the migration window. Add a deprecation warning
  to stderr the first time the token is used, with a pointer
  to `boop auth login`. The window ends at the
  `/webhook/legacy` cutover (BOOP-241e).

- 289f: tenant commands. Add the `boop tenant` subcommand:
  - `boop tenant list` — calls
    `GET /api/me/tenants` (BOOP-274h); prints the slug, role,
    and display name of each membership.
  - `boop tenant use <slug>` — verifies the user is a member
    (re-fetches `/api/me/tenants` if the slug is unknown),
    writes `tenant_id` + `tenant_role` to the config file,
    prints a one-line confirmation.
  - `boop tenant show` — prints the active tenant + role +
    session expiry.
  - `boop tenant logout` — clears the session file (Keychain
    on macOS when opted in).

- 289g: tenant-scoped commands. Add the `boop` subcommands
  that hit `/api/tenants/<id>/*`:
  - `boop runs list [flags]` — proxy to
    `GET /api/tenants/<id>/runs` (BOOP-274a). Flags: `--repo`,
    `--status`, `--mine`, `--triggered-by`, `--from`, `--to`,
    `--cursor`, `--limit`. (Replaces the legacy
    `/api/runs` once the dashboard cutover lands.)
  - `boop runs get <run-id>` — `GET /api/runs/<id>` (existing)
    with the session cookie. (Same wire shape; the legacy CLI
    already does this.)
  - `boop prs list [flags]` — `GET /api/tenants/<id>/prs`
    (BOOP-274c).
  - `boop prs review <owner>/<repo>#<N>` — `POST
    /api/tenants/<id>/prs/<owner>/<repo>/<number>/review`
    (BOOP-274c). Returns the run ID; the CLI follows up with
    `boop runs get <run-id>` for live status.
  - `boop feedback post <run-id>` — `POST
    /api/tenants/<id>/runs/<runID>/feedback` (BOOP-274b).
    Flags: `--rating 1-5`, `--category wrong|noisy|missed
    |outdated|other`, `--comment`, `--finding <pk>` (repeat).
  - `boop config [show|path|set]` — extends the existing
    commands. `config set` accepts `--api-url` and
    `--oauth-client-id`. Drops `--runner-token` and
    `--dashboard-token` from the write surface (they move to
    `boop auth login`).

- 289h: role-aware gating. The CLI reads
  `tenant_role` from the session and:
  - Hides `--reason` prompts that are admin-only.
  - Refuses to send a `PATCH /api/tenants/<id>/config/*` body
    from a `member` session (returns
    `boop: requires admin role`).
  - Surfaces the role in the help banner so users see what
    they can do.
  Does not replace server-side RBAC (BOOP-251 is the source of
  truth); the CLI check is purely UX so a `member` doesn't try
  a 403-bound command and see a confusing HTTP error.

- 289i: typed fetcher. Replace the hand-rolled
  `internal/api/types.go` structs with `oapi-codegen`-generated
  types in `apps/cli/internal/api/types.gen.ts` (TypeScript)
  mirrored to `apps/cli/internal/api/types.gen.go` (Go). Both
  are produced from the `apps/api/openapi.yaml` spec (BOOP-276)
  via `make api-gen` (BOOP-276b/c). Drift check fails the CI
  build.

- 289j: switch the HTTP client. Update
  `internal/client/client.go` to:
  - Read the session JWT from the session file instead of a
    runner token.
  - Forward the JWT as a `Cookie: boop_session=<jwt>` header
    on every request (matches the receiver's auth middleware,
    BOOP-250d).
  - Auto-refresh when the JWT expires mid-command: re-issue
    via `POST /auth/tenant/<slug>/refresh` (a 10-line addition
    to the receiver, gated on the same cookie secret).
  - For the per-tenant path, prepend the tenant slug to the
    `X-Tenant-Id` header when `tenant_id` is set in the config
    (BOOP-280b's TenantSwitcher mirror).

- 289k: tests. Add coverage in
  `apps/cli/cmd/boop/main_test.go` for:
  - `boop tenant list` against a mocked receiver (3
    memberships, 1 admin, 2 member).
  - `boop tenant use` switches the active tenant; the next
    `boop runs list` includes the
    `X-Tenant-Id: <slug>` header.
  - `boop runs list --mine` sends `mine=true` to the receiver.
  - `boop prs review qubitquilt/boop#191` returns the new
    run ID from the receiver's response.
  - `boop feedback post` sends the right body shape.
  - The CLI refuses to dispatch when the session file is
    missing or expired.
  - The CLI fails closed when `tenant_id` is unset and the
    command needs it.

## Files

- `apps/cli/cmd/boop/main.go` (add `auth` + `tenant` +
  `prs` + `feedback` subcommands)
- `apps/cli/cmd/boop/main_test.go`
- `apps/cli/internal/api/types.go` (hand-written types
  retire in favor of generated)
- `apps/cli/internal/api/types.gen.go` (generated)
- `apps/cli/internal/client/client.go` (session-aware)
- `apps/cli/internal/config/config.go` (new schema)
- `apps/cli/internal/render/render.go` (new table renderers)
- `apps/cli/internal/session/session.go` (new)
- `apps/cli/Makefile` (add `api-gen` target from BOOP-276c)
- `apps/receiver/internal/auth/cli_callback.go` (new; 30-line
  handler for `boop auth login`)

## Exit criterion

A fresh user runs `boop auth login acme`; the browser opens;
they complete GitHub OAuth; the CLI stores the session JWT
in `~/.config/boop/session.json` (mode 0600). `boop tenant
list` shows their three memberships. `boop tenant use acme`
switches the active tenant. `boop runs list --mine` returns
the user's reviews. `boop prs review qubitquilt/boop#191`
triggers a Job and returns the run ID. A `member` running
`boop auth login` to a tenant where they hold only the
`member` role still works, but admin-only commands (e.g.
the `PATCH /api/tenants/<id>/config/*` mirror) refuse with
`boop: requires admin role`.

## Depends on

- BOOP-250 (session JWT shape), BOOP-251 (RBAC middleware so
  the CLI sees accurate 403s), BOOP-274 (tenant API endpoints
  the CLI hits), BOOP-276 (OpenAPI types for the typed
  fetcher), BOOP-288 (legacy dashboard removal — the CLI's
  legacy endpoints are gone)

## Stack slot

42.

Sibling to BOOP-290 (Postgres migration). Both depend only
on BOOP-288 and could land in either order; the README's
landing sequence is `289 → 290 → 291 → 292`.

## Note

The CLI does not introduce a new OAuth client type. The
`tenants.github_app_*` columns gain an `allowed_cli_client_ids
text[]` field (migration in BOOP-289's commit). The CLI's
client_id is the same one registered on every per-tenant App
at install time, so the OAuth dance works against any tenant
the user belongs to. The receiver's `/auth/tenant/<slug>/cli-
callback` handler is a thin wrapper over the existing session
mint path (BOOP-250b); it returns the JWT in the JSON body
instead of the cookie so the CLI can read it.

### Offline mode boundary

The legacy `apps/runner/scripts/review.ts` (invoked as
`bun run review`) stays as-is. It is the operator's
personal/local reviewer — uses the operator's `gh auth`
token + their OpenRouter key, never touches the receiver,
never lands in any tenant's run history. It is not a CLI
command; it is a developer tool that lives next to the
runner code.

The CLI's `boop prs review` (BOOP-289f) is the production
review path: it always goes through the receiver, always
counts against the active tenant's daily cap, always uses
the tenant's runner image + budget + persona. The two
share the runner pipeline (`apps/runner/src/index.ts` +
`scripts/artifact-writer.ts`); the receiver drives the
Job via the existing runner env contract, and
`apps/runner/scripts/review.ts` drives the local copy
via `BOOP_LOCAL_REVIEW=1`.

Pricing reconciliation: `bun run review` is unmetered
because no tenant is involved. `boop prs review` is metered
because the tenant owns the budget. This split is intentional
— the personal reviewer is for the operator's own PRs on
the homelab tenant, the CLI is for production. Document
this in `apps/cli/README.md` and
`docs/operations.md#offline-vs-online-reviews` so operators
do not confuse the two.