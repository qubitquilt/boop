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
| Multi-user dashboard   | —          | —             | yes           | yes         |

- **Solo** — one developer, one seat. Reviews queue at
  `boop-low` and yield the cluster first under node
  pressure.
- **Power Solo** — one developer who ships. Cluster-default
  priority, 30 GB of checkout history, and the Plus review
  depth.
- **Team** — a whole org's PRs. Same review priority as
  Power Solo, the Apex review depth, a 100 GB shared pool
  across the org's repos, and the multi-user members page.
- **Enterprise** — negotiated price, `boop-high` queue
  priority, custom quotas. The plan ladder carries zero for
  price / storage; the operator sets those values per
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

## Break-even and utilization

The planned volumes above are pricing inputs, not run
allowances. Reviews have no per-day or per-plan run-count
limit. Actual utilization and per-run cost remain visible in
`/api/stats`; a tenant's configured monthly budget is the
separate cost-control mechanism.

## Why the draft numbers were replaced

An earlier draft priced the tiers at $5 / $50 / $200. At
$0.10 per review that draft loses money at every tier — a
Solo tenant at a modest 50 reviews/month already costs $5.00
in compute (100% of revenue), and Power Solo at 1,500
reviews/month costs $150 against $100 of revenue. The
$15 / $100 / $400 ladder restores the 50% floor at the
planned volumes documented above.

## How the ladder maps onto the tenants table

| `tenants` column       | Solo → Enterprise source                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `plan`                 | `PlanSpecFor(plan)` — onboarding stamps `solo` (BOOP-23), the homelab seed stamps `power_solo` (BOOP-26) |
| `priority_class`       | Stamped from the spec; read per-webhook by the BOOP-21 resolver onto the Job's `priorityClassName`       |
| `daily_review_limit`   | Deprecated (BOOP-383); retained for schema compatibility with no receiver reader or writer               |
| `monthly_review_limit` | Surfaced on the billing page; not enforced by the receiver                                               |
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
