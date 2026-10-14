# Plan: BOOP-46 — cli: multi-tenancy refactor

Date: 2026-09-22 · Status: draft · Phase 14 · Ticket:
[BOOP-46](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/zs5ol8royg8p9jtgnog9hy81)
(stack slot 42; sibling to BOOP-47 — both depend only on
BOOP-45; the README's sequence is 289 → 290 → 291 → 292).
Sibling plans: [288](./2026-09-22-phase-13-boop-45-remove-old-dashboard.md)
· [290](./2026-09-22-phase-15-boop-47-postgres.md)
· [291](./2026-09-22-phase-16-boop-48-personas.md)
· [292](./2026-09-22-phase-17-boop-49-experts.md).

## Goal (ticket, restated)

Replace the legacy `BOOP_RUNNER_TOKEN` auth with per-user,
per-tenant sessions: OAuth device-style login through the
receiver, a local session file, `boop tenant` commands, and
tenant-scoped `runs`/`prs`/`feedback` commands. Same auth +
RBAC as the UIs, text-first. Exit criterion: fresh `boop
auth login acme` → browser OAuth → session file (0600) →
`boop tenant list` shows memberships → `boop runs list
--mine` works → `boop prs review` triggers a Job → a
`member` session gets `boop: requires admin role` on
admin-only commands.

## Current state (verified)

- `apps/cli` is Go: `cmd/boop/main.go` (17.7K) +
  `internal/{api,client,config,render}`. Config carries
  `runner_token` / `dashboard_token` (the 289a replacement
  targets).
- The receiver's tenant API is complete (spec: me,
  me/tenants, summary, config, runs, prs, review trigger,
  feedback, reports, audit, kpis). Session auth is the
  BOOP-24 cookie; admin SSO exists (BOOP-36).
- BOOP-45 removes the legacy dashboard reads the CLI used.

## Decisions

D1 — Config schema (289a) as written: `api_url`,
`session_file` (default `~/.config/boop/session.json`,
0600), `tenant_id`, `tenant_role`, `oauth_client_id`.

D2 — Migration **v20** (lands on SQLite; BOOP-47 ports it
to Postgres with everything else):
`tenants.allowed_cli_client_ids text[] not null default
'{}'`. Seeded by the installation handler at install time
**and** backfilled to `{boop-cli}` for existing tenants
inside the migration, so already-onboarded tenants can use
the CLI without re-onboarding.

D3 — OAuth loopback flow, resolving the ticket's
`urn:boop:cli-callback` sketch into a workable redirect
chain:

1. `boop auth login <slug>` computes a CSRF state, starts a
   loopback listener on `127.0.0.1:0`, and opens
   `<api_url>/auth/tenant/<slug>/login?cli=1&state=<csrf>&port=<port>`.
2. The receiver runs the normal GitHub OAuth dance
   (BOOP-24), verifies membership, checks the CLI
   client id against `allowed_cli_client_ids`, then **302s
   the browser to
   `http://127.0.0.1:<port>/callback?code=<...>&state=<csrf>`**
   — a localhost redirect, not a `urn:` scheme GitHub
   cannot follow. The landing page says "authorized;
   return to the terminal."
3. The CLI listener catches the redirect, verifies
   `state`, and exchanges via `POST
   /auth/tenant/<slug>/cli-callback {code, state}` →
   `{session_jwt, tenant_id, role, expires_at}` (JWT in the
   body, per the ticket).
4. Stores the session (D-289c), switches the active tenant
   unless `--no-switch`.

New receiver file: `internal/auth/cli_callback.go` — a thin
wrapper over the BOOP-24 mint path that returns the JWT
in JSON instead of a Set-Cookie, gated on the
allowed-clients check.

D4 — Session storage (289c) as written: JSON file 0600;
macOS Keychain / Linux secret-service behind
`BOOP_USE_KEYCHAIN=1`; 24h expiry matching the cookie;
refresh-on-use.

D5 — Typed fetcher: **deviation from 289i** — the ticket's
"`types.gen.ts` mirrored to Go" is a slip; the CLI is Go.
Generate `internal/api/types.gen.go` with `oapi-codegen`
(the BOOP-33 pattern the receiver already runs), add
`api-gen` + `api-drift` Makefile targets wired to the same
spec, retire `internal/api/types.go`. No TS target.

D6 — Client: session-aware per 289j, with the same
correction the web made in BOOP-37 — **no `X-Tenant-Id`
header**; the spec carries the tenant in every path. The
client sends `Cookie: boop_session=<jwt>` and auto-refreshes
via `POST /auth/tenant/<slug>/refresh` (receiver addition
per the ticket: ~10 lines, same secret).

D7 — Commands (289f/g): `tenant list|use|show|logout`,
`runs list` (proxy with the spec's query params — repo,
status, mine, triggered_by, from, to, cursor, limit),
`runs get`, `prs list`, `prs review <owner>/<repo>#<N>`,
`feedback post` (`--rating`, `--category`, `--comment`,
repeatable `--finding`), `config show|path|set` (writes
only the new fields; the token flags retire into `auth
login`).

D8 — Role-aware gating (289h): hide admin-only flags,
refuse config PATCH from a member session with
`boop: requires admin role`, print the role in the help
banner. Server RBAC stays the source of truth.

D9 — Deprecation (289e): stderr warning on first legacy
token use pointing at `boop auth login`; the window ends at
the `/webhook/legacy` cutover.

D10 — Offline boundary: `bun run review` stays untouched;
the metered-vs-unmetered split is documented in
`apps/cli/README.md` + `docs/operations.md#offline-vs-online-reviews`
(289's note verbatim).

## Work plan

1. Receiver: migration v20 (D2) + `cli_callback.go` (D3) +
   the refresh route (D6) + spec additions + api-drift
   clean + tests (allowed-clients reject, loopback flow
   with a fake IdP, refresh).
2. CLI: config schema (D1) + session store (D3 of 289c).
3. CLI: `auth login` flow (D3) + client session-aware
   rewrite (D6).
4. CLI: typed fetcher swap (D5) + `tenant`/`runs`/`prs`/
   `feedback`/`config` commands (D7) + render.go tables.
5. Role gating (D8) + deprecation warning (D9).
6. Tests (289k) + docs (D10) + verify + land.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
go test ./...   # apps/cli: 289k cases against a mocked receiver
# manual: boop auth login <homelab-slug> → browser → session file 0600
# manual: tenant list / use / runs list --mine / prs review
# manual: member session → admin command → "requires admin role"
```

## Exit criterion mapping

Every clause of the ticket's exit criterion maps to the
manual checklist above plus the 289k test list; the member
refusal is D8 + the receiver's own 403.

## Doc & CI touchpoints

- docs/cli.md: full rewrite (auth, tenant, role gates,
  offline-vs-online section).
- docs/operations.md: `#offline-vs-online-reviews`.
- apps/cli/README.md: the same boundary note.
- docs/receiver.md: cli-callback + refresh routes.
- tickets README: land BOOP-46.

## Risks / open questions

- GitHub OAuth apps: the receiver's existing OAuth app must
  allow the receiver callback; the CLI adds no new GitHub
  client — the loopback leg is receiver-to-browser only.
- Keychain/secret-service: opt-in paths; file fallback is
  the default (keep the first release boring).
- `boop prs review` counts against the tenant cap — the
  CLI must render the receiver's rate-limit ack body
  (same shape the PRs UI surfaces).

## Effort

2.5–3 days: receiver bits 0.5d, config/session 0.5d, auth
flow 0.5d, commands + render 1d, tests + docs 0.5d.