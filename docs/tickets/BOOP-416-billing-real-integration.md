# BOOP-416: billing — replace the Stripe stub (decision-gated)

## Goal

Decide the billing backend, then land it. Today the three billing
surfaces render a stubbed shape: BOOP-275e ("Stub the Stripe shape
for now; the real integration lands in a follow-up ticket"), 285c,
and 287d — and no follow-up ticket exists.

## Background

The audit of 2026-10-12 (G6) found the stub named in three landed
tickets with no owner. The pricing ladder itself (BOOP-260) is real:
four tiers in one `PlanSpec` table that docs and code both enforce.
What is stubbed is the money path — invoices, payment collection,
and plan changes against it.

## Decision required first

This is a product decision by the repo's own rule — a billing
backend is a new vendor, a new secret in four places
(Deployment/ExternalSecret/OpenBao/docs), and a new charge against
customers. Settle with the maintainer before any code:

1. **Vendor and model** — Stripe subscriptions vs. usage-based vs.
   manual invoicing. The `PlanSpec` shape constrains this.
2. **Secret placement** — a Stripe key follows the four-place rule
   and the BYOK precedent from BOOP-283/335: consider mounting per
   the BOOP-335 pattern rather than env plaintext into etcd.
3. **Whether now** — with the signup gate (BOOP-365) provisioning
   deactivated tenants and the beta closed, the honest option is a
   dated defer.

## Scope

Given a "build it" decision: migrations for the customer/subscription
mirror, the three endpoint replacements behind the existing admin
gates, webhook verification (Stripe signature, constant-time), the
secrets in all four places, and e2e against a test-mode account.

## Non-goals

- No pricing changes; BOOP-260's ladder stands.

## Acceptance

- Either the real integration is live behind the three surfaces with
  e2e in test mode, or each of 275e/285c/287d carries a Status section
  recording the dated defer and this ticket closes as decided.

## Depends on

The maintainer decision above. Nothing code-side.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G6.
- BOOP-283 — the tenant-secrets/KMS precedent for key placement.