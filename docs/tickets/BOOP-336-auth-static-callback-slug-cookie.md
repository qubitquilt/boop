# BOOP-336: receiver — one static tenant callback, slug carried in a cookie

## Status

Landed 2026-10-09 (`7175bf6` — the one static tenant callback; fix-up `c71dd9c` separated the admin callback from it). Exit-criterion verification (mismatched-slug 400, CLI loopback): not recorded.


## Goal

`GET /auth/callback` serves every tenant. The slug moves out
of the URL path and into a host-only cookie written at login,
so the registered `redirect_uri` is static and one callback URL
covers all tenants.

## Background

Today the tenant callback is
`/auth/tenant/{slug}/callback` (`main.go:454`), and
`Callback` reads the tenant off the path:

```go
slug := r.PathValue("slug")
tenant, err := h.cfg.Store.LookupTenantBySlug(r.Context(), slug)
```

`oauth.go:412` then builds `redirect_uri` from the same slug.
GitHub matches `redirect_uri` exactly, so each tenant needs its
own registered callback — a list that grows with every
onboarding and is unsatisfiable for tenants that do not exist
yet. BOOP-335 registers `https://app.booppr.com/auth/callback`
as the single replacement.

The slug cannot simply ride the `state` parameter. The
callback uses it to select a tenant and to pick the
`client_secret` to decrypt (`oauth.go:280`); a
client-controlled slug is an attacker choosing which tenant's
credentials the exchange runs against.

## Design

Reuse the pattern the admin flow already uses
(`adminReturnCookieName`, `setAdminFlowCookie`). At login,
mint the existing opaque `state` nonce plus a second
host-only cookie carrying the slug. At callback, verify
`state` against the nonce cookie as today, then read the slug
from its own cookie.

```
login   → set boop_oauth_state  = <randomHex(32)>   (unchanged)
         set boop_oauth_tenant = <slug>           (new)
         redirect_uri = https://app.booppr.com/auth/callback
callback → constant-time compare ?state= vs state cookie
         read slug from boop_oauth_tenant cookie
```

Both cookies: `HttpOnly`, `Secure`, `SameSite=Lax`,
`Path=/auth/`, 10-minute TTL (`oauthStateTTL`). `Path=/auth/`
means the callback reads them; a cookie scoped narrower would
be invisible at the callback.

## Scope

1. Register `GET /auth/callback` in `main.go`.
2. `Login` sets the slug cookie alongside the state cookie.
3. `Callback` resolves the tenant from the cookie; delete the
   `PathValue("slug")` read.
4. `redirectURI` drops the slug segment — it becomes a
   constant, not a per-tenant string.
5. Remove `GET /auth/tenant/{slug}/callback`.
6. Update `openapi.yaml` and regenerate `types.gen.ts`.

## Regression risk: the CLI loopback flow

`login?cli=1&client_id=&state=&port=` (BOOP-289) rides this
same route and sets its own cookies via `setCLIFlowCookie`
(`oauth.go:230`). Collapsing the path touches it. The CLI leg
mints a one-time code and 302s to `127.0.0.1:<port>/callback`
instead of setting a cookie — it must keep working.

This is the highest-risk part of the change and needs its own
test, not incidental coverage from the browser test.

## Defense-in-depth reduction

Today the path is a second factor: `/auth/tenant/qubitquilt/
callback` names its own tenant. After this change the callback
resolves the slug from a cookie, so a mismatched or replayed
callback no longer self-identifies.

It fails closed. The state check is
`subtle.ConstantTimeCompare` against an unguessable
`randomHex(32)`, and a wrong slug means `redirect_uri` no
longer matches the one GitHub saw, so the exchange is
rejected. Record the tradeoff here so a future reader does not
have to rediscover it.

## Non-goals

- No change to the membership gate or the 403 "not a member"
  page (`oauth.go:442`).
- No change to `boop_session` shape or the 24h TTL.
- No change to the CLI loopback protocol itself.

## Acceptance

- One registered callback URL serves every tenant; a tenant
  onboarded after this change signs in with no new registration.
- Browser login works for both current tenants
  (`michaelruelas`, `qubitquilt`).
- CLI loopback login still completes end to end (covered by a
  test, not manual).
- A callback with a mismatched state is rejected 400.
- A callback with no slug cookie is rejected 400 — it must not
  fall through to a default tenant.
- `grep -rn "auth/tenant/{slug}/callback" apps packages` returns
  nothing.
- `openapi.yaml` and `types.gen.ts` agree; api-drift CI passes.

## Risk

Persisted/external contract: the callback route shape is
public and the CLI depends on it. Validate with the CLI
regression test plus a browser login.

## Related

- BOOP-250 (the OAuth flow), BOOP-289 (CLI loopback)
- BOOP-335 (registers the URL this ticket switches to)