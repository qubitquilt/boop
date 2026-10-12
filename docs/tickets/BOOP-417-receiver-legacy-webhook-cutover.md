# BOOP-417: receiver — legacy webhook cutover (the BOOP-241e follow-up)

## Goal

Drop `/webhook/legacy` and the legacy single-App fallback paths for
good, once every tenant is on the per-tenant `/webhook/{slug}` route.
This is the "follow-up ticket" that BOOP-241e and BOOP-288 both name
and no ticket records.

## Background

BOOP-240 landed the per-tenant path with legacy coexistence "for the
migration window"; BOOP-241e defined a 30-day window and deferred the
drop to "a follow-up ticket (post-288)". BOOP-288 and BOOP-289 both
carry deprecation windows that end at this cutover — the CLI's legacy
`BOOP_RUNNER_TOKEN` flow and the legacy dashboard GET surface
(BOOP-395) are sequenced against it.

The legacy webhook-secret fallback also interacts with
`KeepLegacyWebhookSecret`, the flag the signup-gate review (BOOP-363)
found gates nothing: it is read into `Config` and consulted only by a
boot log line, while the real fallback at the handler gates on
`WebhookSecret == ""` and is live. This ticket is where that flag's
documented semantics and its actual gate get unified or deleted.

## Scope

1. Inventory: which tenants still deliver to `/webhook/legacy` (the
   store knows every tenant and its slug; the receiver logs verify
   every delivery).
2. Migrate or confirm-offboard each remaining tenant; record the
   empty state.
3. Delete the route, the `WebhookSecret` fallback path, and the
   `KeepLegacyWebhookSecret` flag — wiring the flag's documented
   semantics into the one gate that is real (BOOP-363's fix) if the
   cutover needs a window, rather than a log line.
4. End the BOOP-289 CLI deprecation window: remove the legacy token
   flow on the same schedule.
5. Update `docs/receiver.md`, `docs/secrets.md`, and the AGENTS.md
   invariant ("legacy webhook-secret fallback … off by default") in
   the same commit.

## Decision required first

Deleting a route that has carried production traffic is a posture
change: settle the window and the stragglers policy with the
maintainer before the diff.

## Acceptance

- `grep -rn "webhook/legacy\|WebhookSecret" apps/receiver --include="*.go"` returns only intentional test fixtures.
- A redelivered legacy-path webhook 404s; per-tenant paths are
  unaffected (replay one delivery per slug from the GitHub console).
- The AGENTS.md invariant text no longer describes the removed
  fallback.

## Depends on

BOOP-363 (the flag fix ships first and alone), the maintainer
decision, and an empty legacy-delivery inventory.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G6.
- BOOP-395 — the legacy dashboard GET gate, a sibling cutover.