# BOOP-414: auth — settle the 335–338 set against the landed BOOP-279

## Goal

Close or supersede each of BOOP-335 → 338 explicitly. They were
drafted against a BOOP-279 that landed differently, and the README's
Future list still presents all four as open work while BOOP-279's
OIDC admin SSO is live.

## Background

The audit of 2026-10-12 (G5) found the set unreconciled:

- BOOP-279 landed receiver-hosted **OIDC** admin SSO (`/auth/admin/*`,
  `platform_admins` migration v16, the distinct `boop_admin_session`
  cookie) plus a receiver-rendered 403. BOOP-337 proposed **GitHub
  OAuth** admin login and says "replaces 279/279a" — the landed design
  is the other option, so 337 is superseded, not open.
- BOOP-338 ("retire the OIDC + platform_admins seeding story") proposed
  deleting the very mechanism 279 shipped. Its grep-based exit
  criterion is wrong in the new world; its real residue is the
  `docs/secrets.md:81` vs manifest drift it flagged.
- BOOP-335 (register two static GitHub App callback URLs) and 336
  (one static tenant callback, slug in a cookie) remain live operator
  + code work; 336 additionally carries a CLI loopback-regression risk
  it calls its own highest-risk item.

## Scope

1. **BOOP-337, BOOP-338:** close as superseded-by-279 with a short
   Status section saying so. Move 338's `docs/secrets.md` drift fix
   into scope before closing (it is real and independent of the auth
   design).
2. **BOOP-335:** execute — it is an operator action in the GitHub App
   console, no code. Record the callback values in
   `docs/secrets.md` / `docs/operations.md` per the repo rule that
   third-party console values are not recoverable from the repo.
   Report the pre-existing tenant-callback wildcard state; disabling
   it stays a follow-up.
3. **BOOP-336:** keep open, land it — the static callback plus slug
   cookie, with the CLI loopback test it names.
4. **README:** update the Future list to match (BOOP-412 covers the
   grep edits; this ticket owns the decision text).

## Decision required first

Per the repo rule, the supersede/close calls on 337/338 are product
decisions: both tickets propose behavior the code marks deliberate.
Settle with the maintainer before closing. 335/336 need no decision.

## Acceptance

- 337/338 carry a Status section reading superseded (or, if the
  maintainer overrules, reopened with the new design recorded).
- 335's callback values are recorded in the docs.
- 336's acceptance (mismatched-slug 400, old-path grep empty,
  api-drift clean, CLI loopback test) passes.

## Depends on

Nothing. 336 depends on 335 operationally.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G5, G8.