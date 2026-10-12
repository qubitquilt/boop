# BOOP-335: GitHub App — register the two static callback URLs

## Status

Landed 2026-10-09 (`dfa5d4d` — the callback URLs recorded in docs, and the GitHub-App registration they document made real). Exit-criterion verification: not recorded.


## Goal

Register `https://app.booppr.com/auth/callback` and
`https://admin.booppr.com/auth/admin/callback` on the BoopPr
GitHub App, with wildcard matching **off**, and drop the
per-tenant `/auth/tenant/<slug>/callback` registration.

No code ships in this ticket. It is the operator action that
unblocks BOOP-336 and BOOP-337, both of which depend on these
exact values.

## Background

The admin SSO surface has been unconfigured since it landed.
`GET /auth/admin/login` answers 503:

```
$ curl -sI "https://admin.booppr.com/auth/admin/login?return=%2Ftenants"
503 admin SSO not configured

$ kubectl logs deploy/boop-receiver -n dev-tools | grep -i admin
WARN "admin login: not configured"
     err="BOOP_ADMIN_OIDC_ISSUER / BOOP_ADMIN_OIDC_CLIENT_ID are unset"
```

BOOP-279a shipped the admin surface behind an OIDC IdP. We are
switching it to the GitHub OAuth flow the receiver already runs
for tenants (`internal/auth/oauth.go`), because GitHub is where
the answer to "who is a platform admin" already lives: the
`qubitquilt` org ownership table.

GitHub is not an OIDC issuer —
`https://github.com/.well-known/openid-configuration` returns
404 — so the existing `adminOIDCClient` (go-oidc) cannot be
pointed at it. Direct GitHub OAuth is the path, and it reuses
`githubOAuthAPI` (`AuthorizeURL` / `ExchangeCode` /
`FetchUser`) unchanged.

GitHub enforces an exact `redirect_uri` match against the
registered callbacks. The current tenant callback is
`https://app.booppr.com/auth/tenant/<slug>/callback`, which
varies per tenant and cannot be registered for tenants that do
not exist yet. Collapsing it to one static URL per surface
(BOOP-336) is what makes two registrations enough.

## Why the admin URL is the longer path

The two static callbacks are **not** the same path on
different hosts. The admin one keeps `/auth/admin/`:

```
tenant: https://app.booppr.com/auth/callback        → Callback
admin:  https://admin.booppr.com/auth/admin/callback → AdminCallback
```

Both console origins proxy `/auth/*` to the SAME receiver
(`apps/web-tenant/next.config.mjs`, `apps/web-admin/next.config.mjs`),
so the host alone does not pick the handler — the path does.
An earlier draft of this ticket recorded the admin URL as
`https://admin.booppr.com/auth/callback`, which GitHub would
have delivered to the tenant `Callback` handler. That handler
reads `boop_oauth_state`, a cookie the admin flow never sets,
so the answer is 400 "invalid state" and no admin can sign in.
Register the longer path. `adminRedirectURI` builds it from the
`auth.AdminCallbackPath` constant that `main.go` also
registers on the mux, and `admin_route_test.go` drives the
round trip from the advertised value, so the two cannot
diverge again.

## Scope

1. BoopPr GitHub App → Settings → General → Callback URLs:
   - add `https://app.booppr.com/auth/callback`
   - add `https://admin.booppr.com/auth/admin/callback`
   - remove `https://app.booppr.com/auth/tenant/<slug>/callback`
2. Confirm wildcard matching is **disabled** on both entries.
3. Report the existing wildcard setting for the pre-existing
   tenant callback (see Background note below).

## Wildcard matching

GitHub added a per-callback "Wildcard Matching" toggle. Per
GitHub's own warning it "can expose your app to security risks,
because it allows an attacker to send authorization codes to any
subdomain or subdirectory of the callback URL."

The risk is concrete here. `booppr.com` apex is the public
marketing site (`boop-web-site:3003`) and `api.booppr.com`
serves the receiver directly. An authorization code is a
single-use credential `ExchangeCode` trades for an access
token. A wildcard rooted at `https://booppr.com/` would match
every one of those subdomains.

GitHub also documents that the wildcard rules fail the host
root itself (`https://example.com/` does not match
`https://example.com/path`), so a wildcard is not a way to
cover both surfaces anyway. Use the two explicit URLs.

## Note: the pre-existing tenant callback

GitHub states: "Apps that had a single callback URL enabled
prior to August 3, 2026 have wildcard matching enabled for that
callback URL." If the BoopPr App predates that date, its
existing tenant callback may have wildcards on, meaning
`https://app.booppr.com/<anything>` could already receive
authorization codes.

Record the current state. Disabling it is safe — the tenant
callback is always exactly
`https://app.booppr.com/auth/tenant/<slug>/callback`
(`oauth.go:412`). Treat the disable itself as a follow-up if
the operator wants it separated from this ticket.

## Acceptance

- The App lists exactly the two callback URLs above, no others.
- Wildcard matching is off on both.
- `docs/secrets.md` and the GitHub App setup walkthrough record
  the two URLs as the registered values.
- No receiver change yet — `GET /auth/admin/login` still 503s
  until BOOP-337 lands. That is expected.

## Risk

External configuration on a third-party console. Not
recoverable from the repo, so the recorded values in
`docs/secrets.md` are the durable artifact.

## Related

- BOOP-279 / BOOP-279a (the admin SSO surface this unblocks)
- BOOP-336 (tenant callback collapse), BOOP-337 (admin GitHub login)