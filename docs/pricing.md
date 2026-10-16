# BoopPr pricing

The four tiers, what each one buys, and the unit economics
behind them. The enforcement side of this table lives in
`apps/receiver/internal/store/pricing.go` (`PlanSpec`); the
tests in `pricing_test.go` pin the two together, so a change
to this document and a change to the ladder land in the same
commit.

Status: **draft numbers**. The per-review compute cost below
is a planning estimate — re-validate it against real per-run
cost from `/api/stats` (the store already aggregates
per-run token + cost rows,
`apps/receiver/internal/store/stats.go`) before publishing
these numbers publicly.

## Tiers

|                        | Solo       | Power Solo    | Team          | Enterprise  |
| ---------------------- | ---------- | ------------- | ------------- | ----------- |
| Price                  | $15/mo     | $100/mo       | $400/mo       | custom      |
| Priority class         | `boop-low` | `boop-medium` | `boop-medium` | `boop-high` |
| Storage (per-repo PVC) | 1 GB       | 30 GB         | 100 GB shared | custom      |
| Reviews per day        | 5          | 50            | 200           | custom      |
| Multi-user dashboard   | —          | —             | yes           | yes         |

- **Solo** — one developer, one seat. Reviews queue at
  `boop-low` and yield the cluster first under node
  pressure.
- **Power Solo** — one developer who ships. Cluster-default
  priority, 30 GB of checkout history, and headroom for a
  full day of reviews.
- **Team** — a whole org's PRs. Same review priority as
  Power Solo (the review Job is identical; only volume
  differs), a 100 GB shared pool across the org's repos,
  and the multi-user members page.
- **Enterprise** — negotiated price, `boop-high` queue
  priority, custom quotas. The plan ladder carries zero for
  price / storage / cap; the operator sets the columns per
  contract.

## Unit economics

- **Marginal compute cost per review: $0.10.** LLM tokens
  plus runner seconds for a median PR review. This is the
  planning number; the validation caveat above applies.
- **Gross-margin floor: 50%.** COGS may not exceed half of
  revenue at the planned utilization.

Two volumes follow from those numbers, per tier:

```
break-even volume      = price / $0.10        (0% margin)
50%-margin volume      = price / $0.20        (COGS = 50% of revenue)
```

## Worked example at the planned review volume

The planned volume is the 50%-margin volume: the sustained
monthly load at which the tier funds its compute with the
target margin.

| Tier       | Planned volume       | Revenue  | Compute | Gross profit | Margin   |
| ---------- | -------------------- | -------- | ------- | ------------ | -------- |
| Solo       | 75/mo (2.5/day)      | $15.00   | $7.50   | $7.50        | 50%      |
| Power Solo | 500/mo (~16.7/day)   | $100.00  | $50.00  | $50.00       | 50%      |
| Team       | 2,000/mo (~66.7/day) | $400.00  | $200.00 | $200.00      | 50%      |
| Enterprise | per contract         | per deal | —       | —            | per deal |

## Break-even and the daily caps

The daily cap is a **burst ceiling**, not an included
allowance. The break-even table is what keeps that honest:

| Tier       | Cap        | Cap-saturated volume (30d) | Break-even volume    | Margin at saturation        |
| ---------- | ---------- | -------------------------- | -------------------- | --------------------------- |
| Solo       | 5/day      | 150/mo                     | 150/mo (5/day)       | 0% (break-even)             |
| Power Solo | 50/day     | 1,500/mo                   | 1,000/mo (~33/day)   | −50% ($150 compute vs $100) |
| Team       | 200/day    | 6,000/mo                   | 4,000/mo (~133/day)  | −50% ($600 compute vs $400) |
| Enterprise | negotiated | per contract               | priced into the deal | n/a                         |

Reading of the table:

- **Solo** saturates exactly at break-even — a Solo tenant
  physically cannot lose the platform money in a month.
- **Power Solo / Team** saturate at 1.5× break-even. The
  ladder prices the median tenant (the 50%-margin volume
  above), and the cap bounds the worst case; a tenant
  pinned at 100% of cap for a full month is an upgrade
  conversation, and the utilization signal to start it is
  visible in `/api/stats` per-run cost. This is the same
  shape consumer cloud plans use: cap >> median, metered
  median.

## Why the draft numbers were replaced

An earlier draft priced the tiers at $5 / $50 / $200. At
$0.10 per review that draft loses money at every tier — a
Solo tenant at a modest 50 reviews/month already costs $5.00
in compute (100% of revenue), and Power Solo at its 50/day
cap costs $150 against $50 of revenue. The $15 / $100 /
$400 ladder restores the 50% floor at the planned volumes
documented above.

## How the ladder maps onto the tenants table

| `tenants` column       | Solo → Enterprise source                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `plan`                 | `PlanSpecFor(plan)` — onboarding stamps `solo` (BOOP-23), the homelab seed stamps `power_solo` (BOOP-26) |
| `priority_class`       | Stamped from the spec; read per-webhook by the BOOP-21 resolver onto the Job's `priorityClassName`       |
| `daily_review_limit`   | Enforced by the BOOP-21 cap gate (`rate_limited` ack at 00:00 UTC reset)                                 |
| `monthly_review_limit` | Surfaced on the billing page; enforcement is a future pass                                               |
| `storage_quota_gb`     | PVC size the BOOP-14 onboarding controller requests per repo                                             |

The ladder source is
`apps/receiver/internal/store/pricing.go`; the billing page
(`/t/<slug>/billing`, BOOP-42) reads the limits from the
tenant row via `GET /api/tenants/<id>` — no separate
endpoint.

## Persona tier floor (BOOP-48)

Personas carry a `tier_min` (default `solo`). A tenant can only
pick a persona whose floor its plan covers — a `team` persona is
invisible to a `solo` tenant's picker, and a raw PATCH that names
one 422s. The same gate shape governs 292's skill ceilings.

## Skill ceilings (BOOP-49)

Each tier carries a `max_skills_per_review` ceiling
(`tier_skill_quotas`): solo 3, power_solo 5, team 8,
enterprise 12. The receiver resolves the dispatch menu
before submit — tier-eligible, allow-listed, capped — and
stamps the Job; the classifier ranks within it. Operators
tune the ceiling via `PATCH /api/admin/tiers/<tier>`.
