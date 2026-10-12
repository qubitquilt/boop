# BOOP-338: docs — retire the OIDC + platform_admins seeding story

## Status

Landed 2026-10-09 (`dfa5d4d` — the OIDC seeding story retired from `docs/secrets.md`). Exit-criterion verification: not recorded.


## Goal

`docs/secrets.md`, `docs/operations.md`, and `docs/receiver.md`
describe an admin SSO flow that BOOP-337 replaces. Bring them
back in line with what the code does.

## Background

BOOP-279a documented admin SSO as: configure an OIDC IdP via
`BOOP_ADMIN_OIDC_*`, then seed a `platform_admins` row so the
callback's subject-or-email lookup matches. That was never
configured, and after BOOP-337 neither step applies — GitHub
org ownership is the admission rule and the table is not read.

Docs that describe a path an operator cannot follow are worse
than docs that describe nothing: the seeding snippet in
`docs/operations.md` inserts an empty `oidc_sub`, which is the
`NOT NULL` primary key of `platform_admins`, and the real adopt
path expects an `email:<addr>` placeholder
(`platform_admins.go:104`). It would fail.

## Scope

1. `docs/secrets.md:63-98` — the "Admin SSO surface (BOOP-279)"
   section. Replace the OIDC IdP coordinates with the GitHub
   credentials the admin flow uses. Record the two registered
   callback URLs from BOOP-335.
2. `docs/operations.md:228-259` — the platform-admin bootstrap.
   The seeding SQL goes away with the table's read path; replace
   with the GitHub org-ownership rule. Note what
   `platform_admins` still backs (BOOP-287e settings UI) and
   that it is no longer the admission source.
3. `docs/receiver.md:613-625` — the "Admin SSO (BOOP-279a)"
   paragraph. Rewrite for the GitHub flow; the route table row
   at `:86` needs the same correction.
4. `docs/development.md:140-168` — the local dev section points
   at `BOOP_ADMIN_OIDC_ISSUER` and suggests `dex` / `ory/hydra`
   as local IdPs. Replace with the GitHub flow's local setup.

## Known drift, adjacent

`docs/secrets.md:81` claims the OIDC issuer and client id are
"plain ConfigMap/env values" while the secret rides OpenBao.
`apps/k8s/base/deployment.yaml:252-275` reads all three from
`boop-secrets` via `secretKeyRef`. The doc contradicts the
manifest. Fix or delete the sentence while the section is open.

## Non-goals

- No code change.
- No decision on whether `platform_admins` is deleted or kept
  as a deny-list (see BOOP-337; tracked separately).

## Acceptance

- No doc tells an operator to configure `BOOP_ADMIN_OIDC_*` or
  seed `platform_admins` for login.
  `grep -rn "BOOP_ADMIN_OIDC" docs/` returns nothing.
- The documented bootstrap SQL, if any, is executable against the
  shipped schema.
- `docs/receiver.md`'s route table matches the handlers
  registered in `main.go`.

## Risk

Docs-only. Narrow link and schema validation; do not run the
full suite.

## Related

- BOOP-335 (callback URLs), BOOP-337 (the change that makes
  these docs stale)