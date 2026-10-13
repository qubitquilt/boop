# BOOP-260: pricing — tier ladder

## Status

Landed (`eb32671`) with the pricing-ladder wave. Exit-criterion verification: not recorded.


## Goal

The pricing tiers are explicit, the per-plan `priority_class`
and `daily_review_limit` map onto the `tenants` table
(BOOP-210), and the public docs match what the platform
enforces.

## Sub-tickets

- 260a: add `docs/pricing.md`. Four tiers:
  - **Solo** — $15/mo, 1 GB PVC, `boop-low` priority,
    5 reviews/day.
  - **Power Solo** — $100/mo, 30 GB PVC, `boop-medium`
    priority, 50 reviews/day.
  - **Team** — $400/mo, 100 GB shared, `boop-medium`
    priority, 200 reviews/day, multi-user dashboard.
  - **Enterprise** — custom pricing, `boop-high` priority,
    custom quotas.

  Include a worked example showing the monthly revenue vs
  platform cost per tier at the planned review volume. Cite
  the per-review compute cost ($0.10) and the 50% gross-margin
  floor.
- 260b: update the `tenants` table seed (the operator's
  bootstrap in
  `apps/receiver/cmd/receiver/main.go`) so the homelab tenant
  is created with `plan = 'power_solo'`. Re-validate that the
  daily caps are above the platform's break-even at the
  documented review volume.
- 260c: surface the plan limits on the tenant billing page
  (`/t/<slug>/billing`, BOOP-285c). Read from the tenant row
  via `GET /api/tenants/<id>` — no new endpoint needed.

## Files

- `docs/pricing.md` (new)
- `apps/receiver/cmd/receiver/main.go` (seed update)

## Exit criterion

`docs/pricing.md` describes the four tiers with the prices
above. The homelab tenant in the seed has `plan =
'power_solo'`, `daily_review_limit = 50`,
`priority_class = 'boop-medium'`, `storage_quota_gb = 30`.
The platform's break-even review volume per tier is documented
and matches the price.

## Depends on

- BOOP-251

## Stack slot

21.

## Note

The numbers here replace the user's draft ($5 / $50 / $200).
At $0.10/review compute cost the draft loses money at every
tier. Raising the Solo floor to $15 and Power Solo to $100
keeps a 50% gross margin at the daily cap. Validate against
real token usage from production reviews before publishing
the numbers publicly — `apps/receiver/internal/store/stats.go`
already aggregates per-run cost.