# BOOP-337: receiver — admin login over the GitHub OAuth flow

## Status

Landed 2026-10-09 (`7175bf6` — admin sign-in over GitHub OAuth, replacing 279's never-configured OIDC login; docs fix-up `358b5c1`). Exit-criterion verification: not recorded.


## Goal

Replace the OIDC-only admin login with the GitHub OAuth flow
the receiver already runs for tenants. A platform admin signs
in with GitHub; membership of the `qubitquilt` org is the
admission rule. No IdP to provision, no `platform_admins` row
to seed.

## Background

BOOP-279a shipped admin SSO against a configurable OIDC IdP
(`BOOP_ADMIN_OIDC_*`). It has never been configured —
`adminOIDC()` returns an error and `/auth/admin/login` answers
503 "admin SSO not configured" (BOOP-335).

We are dropping the OIDC path. GitHub is not an OIDC issuer
(`github.com/.well-known/openid-configuration` → 404), so the
go-oidc client cannot be pointed at it, and GitHub's OAuth
response carries no `id_token` and no `email_verified`. The
tenant flow (`internal/auth/oauth.go`) already implements
GitHub's user-to-server OAuth correctly and is in production
use — `githubOAuthAPI` exposes exactly the three calls needed
(`AuthorizeURL`, `ExchangeCode`, `FetchUser`).

Admission becomes the org-ownership question, answered with the
same access token the callback already holds:

```
GET /orgs/qubitquilt/memberships/{user}
```

The user's own token answers this, so no extra permission grant
is required. GitHub Apps can authenticate on behalf of a user;
an app does not need to be installed for a user to authorize it.

> **Correction (issue #371).** The conclusion above is wrong.
> The first sentence is true — an App can get a user token
> without being installed — but a GitHub App's user-to-server
> token **inherits the App's installation permissions**. The
> BoopPr App shipped with repository permissions only, so this
> call returned `403 Resource not accessible by integration`
> and every admin sign-in 502'd. The BoopPr App needs the
> organization `Members: read` permission. The rest of this
> ticket's design stands; see
> [secrets.md](../secrets.md#github-app-setup-walkthrough).

## Design

Two routes on `admin.booppr.com`, mirroring the tenant pair:

```
GET /auth/admin/login     → seed cookies, redirect to GitHub
GET /auth/admin/callback  → exchange, check org, mint cookie
```

The existing admin flow cookies (`adminStateCookieName`,
`adminNonceCookieName`) and `safeReturnPath` already do the
right thing — reuse them. Reuse `setAdminFlowCookie` exactly.

The callback then calls the membership endpoint and requires
`role == "admin"`. A non-owner gets the existing
`writeNotPlatformAdminPage` 403 — the non-admin path never
reaches the admin UI.

On success, `MintAdminSession(sub)` stamps `platform_admin`
unconditionally (`session.go:233`), so the `/api/admin/*` gate
needs no change. The sub is the GitHub user id, matching
`SessionClaims.Subject` on the tenant side.

## Scope

1. Replace the OIDC client usage in `AdminLogin` /
   `AdminCallback` with `githubOAuthAPI`.
2. Admin admission: org-ownership check on the fresh token.
3. `redirectURI` for the admin flow must use the admin origin,
   not `PublicBaseURL`. See below.
4. `apps/web-admin/src/app/login/page.tsx` — point the button
   at the admin login route.
5. Drop the now-unused OIDC config and the
   `BOOP_ADMIN_OIDC_*` env block if nothing else reads it.

## redirect_uri bug (must fix in this ticket)

`adminRedirectURI` (`admin.go:433`) returns
`PublicBaseURL + "/auth/admin/callback"`, and
`PUBLIC_API_URL` is `https://app.booppr.com`. The admin flow
starts on `admin.booppr.com`, so the redirect_uri points at
the wrong origin.

This was never caught because the route 503s before reaching
it. Fixing only the IdP would trade the 503 for a `502 oidc
discovery failed` or a callback on the wrong host. `BOOP_ADMIN_UI_URL`
is read into config (`oauth.go:126`) but is set in no manifest.

Derive the admin callback from the request host, or from a new
admin-specific config value wired in the Deployment. The
tenant flow keeps using `PublicBaseURL` — it is correct there.

## Cookie scoping

Two host-only cookies, unchanged and independent:

- `boop_session` (tenant) — `BOOP_SESSION_JWT_SECRET`
- `boop_admin_session` (admin) — `BOOP_ADMIN_SESSION_JWT_SECRET`

The separation is deliberate (`docs/secrets.md:69-74`):
rotating one must not log the other out, and a token minted
under one secret must verify nowhere near the other surface.

**No shared cookie and no `Domain=.booppr.com`.** Sharing
identity across subdomains was considered and rejected: a
domain-wide cookie reaches `api.`, `hooks.`, and the
`booppr.com` marketing site, and one XSS on any of them would
exfiltrate both sessions. Each surface authenticates on its
own; the double sign-in is accepted (1-2 affected users).

Identity is shared — `SessionClaims.Subject` is the GitHub user
id on both sides. Authority is not: tenant checks
`tenant_memberships`, admin checks org ownership.

## platform_admins becomes vestigial

With GitHub authoritative, nothing reads `platform_admins` for
admission. BOOP-287e built a management UI for it
(`GET/POST/DELETE /api/admin/settings/admins`). Decide
separately whether to delete the table or keep it as an
explicit deny-list. Out of scope here.

## Acceptance

- `curl -sI https://admin.booppr.com/auth/admin/login` returns
  302 to `github.com/login/oauth/authorize`.
- An owner of the `qubitquilt` org signs in and lands on
  `/tenants` with the seeded tenants visible.
- A GitHub user who is not a `qubitquilt` owner hits the 403
  page, and the admin UI is never reached.
- The callback lands on `admin.booppr.com` (not
  `app.booppr.com`), and a tampered `state` is rejected 400.
- `boop_session` and `boop_admin_session` are separate host-only
  cookies; neither is readable from the other subdomain.
- An unauthenticated `/tenants` still redirects to `/login`.
- Unconfigured `BOOP_ADMIN_OIDC_*` no longer 503s — the route
  works with GitHub credentials alone.

## Risk

Module contract: the admin route shape and its admission rule
are new. The `platform_admin` claim mint is unchanged. The
redirect_uri change touches the admin flow only — the tenant
flow's `redirectURI` is out of scope.

## Related

- BOOP-279 / BOOP-279a (the OIDC surface this replaces)
- BOOP-251 (`RequirePlatformAdmin`), BOOP-335 (registers the URL)