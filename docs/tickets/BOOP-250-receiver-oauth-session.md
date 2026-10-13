# BOOP-250: receiver — GitHub OAuth user flow + session JWT

## Status

Landed (`18097cf`) with the OAuth/session wave. Exit-criterion verification: not recorded.


## Goal

Tenant members authenticate via GitHub OAuth. The receiver
issues a short-lived session JWT in an HttpOnly Secure
SameSite=Strict cookie.

## Sub-tickets

- 250a: add `/auth/tenant/<slug>/login` and
  `/auth/tenant/<slug>/callback` to the receiver mux in
  `apps/receiver/internal/auth/oauth.go`. Login redirects to
  GitHub's OAuth endpoint using the per-tenant App's
  `client_id` and a CSRF nonce stored in a short-lived cookie.
  Callback exchanges the `code` for an access token, fetches
  the user profile, looks up
  `tenant_memberships(github_user_id)`, and verifies the user
  is a member of `<slug>`. If not, return 403 and a clear
  "not a member" page.
- 250b: add `apps/receiver/internal/auth/session.go`. JWT
  shape: `{sub: github_user_id, tenants: [{id, role}], exp,
  iat, jti}`. Signed HS256 with the secret from
  `BOOP_SESSION_JWT_SECRET` (separate from
  `BOOP_JOB_TOKEN_SECRET` so rotation does not affect runner
  auth). Cookie name `boop_session`, 24h expiry,
  refresh-on-use.
- 250c: add `/auth/logout` in
  `apps/receiver/internal/auth/logout.go`. Clears the cookie
  and revokes the `jti` in an in-memory revocation list (with
  the same TTL as the JWT — no persistent store needed).
- 250d: middleware `RequireSession` in
  `apps/receiver/internal/auth/middleware.go` reads the
  cookie, verifies the JWT (signature + exp + revocation
  list), and attaches the claims to the request context.
  Handlers reach the claims via
  `auth.ClaimsFromContext(r.Context())`.
- 250e: refresh-on-use. A middleware step refreshes any JWT
  with less than 6 hours of life remaining by re-signing it
  with a fresh `jti`. Same cookie attributes, same name. The
  revocation list TTL is keyed on `jti`, not on the cookie, so
  rotation is safe.

## Files

- `apps/receiver/internal/auth/session.go` (new)
- `apps/receiver/internal/auth/oauth.go` (new)
- `apps/receiver/internal/auth/logout.go` (new)
- `apps/receiver/internal/auth/middleware.go` (new)
- `apps/receiver/internal/auth/session_test.go` (new)
- `apps/receiver/cmd/receiver/main.go` (route registration)

## Exit criterion

A user clicks "Sign in with GitHub." GitHub's OAuth flow runs.
The user lands back on the dashboard with a `boop_session`
cookie. A request to `/api/me` returns the JWT claims.
Removing the cookie and retrying redirects to
`/auth/tenant/<slug>/login`. A user without a
`tenant_memberships` row gets a 403 page at callback. Logging
out invalidates the cookie; the same JWT cannot be reused
even if replayed.

## Depends on

- BOOP-241

## Stack slot

19.