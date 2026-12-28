# BoopPr pricing

The four tiers, what each one buys, and the unit economics
behind them. The enforcement side of this table lives in
`apps/receiver/internal/store/pricing.go` (`PlanSpec`); the
tests in `pricing_test.go` pin the two together, so a change
to this document and a change to the ladder land in the same
commit.

Status: **measured 2026-12-27 (#467), small window**. Over
the trailing 30 days the live receiver recorded 223
platform runs (no BYOK runs in the window) at **$0.028
average / $0.022 median** token cost per review - 3.6x
under the $0.10 planning estimate this ladder was built
on, so the maintainer-set prices and allowances below
stand unchanged with margin headroom (Team's $50 budget
funds ~1,790 average reviews against the 500 planned).
Caveats, honestly: the window is small and dominated by
the homelab tenant's repos, and `review_depth` was
unrecorded on every live run (the runner does not report
it yet), so the by-depth split in `/api/stats` is
code-ready but not live-measured. Re-measure as volume
grows; the landing page may now publish the figures
below (#460).

## Tiers

Flat pricing, no per-seat metering. Every tier's dashboard
is multi-member; membership is tenant RBAC, not a plan axis.

|                          | Free       | Team          | Business      | Enterprise   |
| ------------------------ | ---------- | ------------- | ------------- | ------------ |
| Price                    | $0         | $100/mo       | $400/mo       | custom       |
| Priority class           | `boop-low` | `boop-medium` | `boop-medium` | `boop-high`  |
| Storage (per-repo PVC)   | 1 GB       | 30 GB         | 100 GB        | custom       |
| Platform token budget    | BYOK-only  | $50/mo        | $200/mo       | per contract |
| Intelligence retention   | 30 days    | 90 days       | 365 days      | per contract |
| Auto-fix (write profile) | -          | yes           | yes           | yes          |
| Packets per review       | 3          | 5             | 8             | 12           |
| Max concurrent reviews   | 1          | 3             | 6             | 12           |
| Deepest review depth     | base       | plus          | apex          | apex         |

- **Free** - public repositories / OSS only, bring your own
  key (#462). Eligibility is enforced at onboarding/install
  time (every installed repo must be public, else the paid
  entry tier is stamped) and again at submit time: a
  private repo on a Free tenant gets no run - refused, never
  silently upgraded. The webhook paths read visibility from
  the delivery payload; the on-demand re-review and the
  queued drains fetch the pull request first and carry its
  answer, failing closed (retryable, no run started) when
  the fetch carries no visibility. A coalesced follow-up
  submits with no fresh fetch: its pending head exists only
  because the delivery or run it follows already passed
  this gate, so it inherits that verdict. One review at a
  time at `boop-low` priority, base depth, 1 GB of checkout
  history per repo.
- **Team** - the entry paid tier. Cluster-default priority,
  30 GB of checkout history, the Plus review depth, and a
  $50/mo bundled platform-token allowance.
- **Business** - a whole org's PRs. Same review priority as
  Team, the Apex review depth, 100 GB of storage, and a
  $200/mo bundled platform-token allowance.
- **Enterprise** - negotiated price, `boop-high` queue
  priority, custom quotas. The plan ladder carries zero for
  price / storage / token budget; the operator sets those
  values per contract.

## Platform tokens and BYOK (#464)

- **Platform mode** (the default for new paid tenants): the
  tenant draws on the tier's bundled monthly token budget,
  metered in USD of token cost from per-run telemetry,
  reset on the calendar month (UTC). Exhaustion is a hard
  stop - platform-token runs are refused with a "switch to
  BYOK or upgrade" state. There is no metered or soft
  overage.
- **BYOK mode**: the tenant's own provider profile /
  OpenRouter key pays for tokens, so no allowance cap
  applies. Plan depth, concurrency, storage, and packet
  caps still apply - "unlimited" means no token-allowance
  cap only.
- **Free** is BYOK-only: no platform-token allowance
  exists on that tier.

## Intelligence retention (#463)

Code intelligence that lasts PR to PR is a tier lever:
each plan declares how long the receiver keeps a tenant's
PR summaries, findings ledger, and repo learnings.

| Tier       | Window                         |
| ---------- | ------------------------------ |
| Free       | 30 days                        |
| Team       | 90 days                        |
| Business   | 365 days                       |
| Enterprise | per contract (no ladder prune) |

The retention tick prunes per tenant: summaries past the
window, **resolved** findings past the window (open
findings are live work and never pruned), and repo
learnings not updated within the window. The billing page
shows the window from the plan ladder.

## Review depth and cost (#466)

Depth is the second axis of the pricing story: a plan buys
every depth up to its MaximumReviewDepth (Free: base; Team:
plus; Business/Enterprise: apex), and the runner records
the depth each run actually executed (`run_stats.
review_depth`, validated base/plus/apex at ingest).

Cost attribution is actuals, not a synthetic
multiplier: the platform allowance (#464) draws each run's
reported token cost (`cost_usd`) whatever depth it ran at,
so a deeper review - more experts, more passes - draws
more budget because it genuinely cost more. `/api/stats`
breaks the window down by depth (`by_depth`: runs, average
cost, total cost, average tokens per tier), which is the
measured mapping #467 re-validates the $0.10 planning
estimate against.

| Depth | Buys                                   | Draws on allowance |
| ----- | -------------------------------------- | ------------------ |
| base  | the classifier's panel, capped         | actual run cost    |
| plus  | base + review breadth                  | actual run cost    |
| apex  | plus + the full panel and extra passes | actual run cost    |

## Unit economics

- **Marginal compute cost per review: $0.10 planned,
  $0.028 measured** (avg, 30 days to 2026-12-27; median
  $0.022). LLM tokens plus runner seconds for a median PR
  review. The ladder keeps the conservative planning
  number's allowances; the measurement says they carry
  headroom, not risk.
- **Gross-margin floor: 50%.** COGS may not exceed half of
  revenue at the planned utilization.

Two volumes follow from those numbers, per tier:

```
break-even volume      = price / $0.10        (0% margin)
50%-margin volume      = price / $0.20        (COGS = 50% of revenue)
```

## Worked example at the planned review volume

The planned volume is the 50%-margin volume - also the
volume the platform-token budget funds at the planning
estimate: the sustained monthly load at which the tier
funds its compute with the target margin.

| Tier       | Planned volume       | Revenue  | Compute (budget) | Gross profit | Margin   |
| ---------- | -------------------- | -------- | ---------------- | ------------ | -------- |
| Free       | BYOK                 | $0       | tenant-paid      | -            | -        |
| Team       | 500/mo (~16.7/day)   | $100.00  | $50.00           | $50.00       | 50%      |
| Business   | 2,000/mo (~66.7/day) | $400.00  | $200.00          | $200.00      | 50%      |
| Enterprise | per contract         | per deal | per contract     | -            | per deal |

## Break-even and utilization

The planned volumes above are pricing inputs, not run
allowances. Reviews have no per-day or per-plan run-count
limit (`monthly_review_limit` stays 0 = unset on every
tier). Actual utilization and per-run cost remain visible
in `/api/stats`; a tenant's configured monthly budget is
the separate cost-control mechanism, and the platform-token
allowance above is the tier-level one.

## Existing-tenant migration (#461, migration v83)

| Old plan     | New plan     | Price effect                                    |
| ------------ | ------------ | ----------------------------------------------- |
| `solo`       | `team`       | grandfathered at $15/mo (price override, below) |
| `power_solo` | `team`       | $100/mo (ladder price, unchanged)               |
| `team`       | `business`   | $400/mo (ladder price, unchanged)               |
| `enterprise` | `enterprise` | custom, unchanged                               |

Grandfathering: migrated solo tenants keep $15/mo locked
until they change plan or cancel. The lock is the nullable
`tenants.price_override_usd` column (NULL = ladder price);
the effective price is the override when set on a Team row,
else `PlanSpecFor(plan).MonthlyPriceUSD`. A plan change
clears the override: onboarding (the only plan writer)
clears the column when a re-stamp changes the plan, and
the effective price ignores an override on any plan other
than Team, so a stale lock can never price a Free tenant
at $15.

`tier_skill_quotas` keys and persona/skill `tier_min`
values remap by quota rung, not by tenant plan:
`solo->free` (3), `power_solo->team` (5), `team->business`
(8), `enterprise->enterprise` (12). The persona `tier_min`
default is `free`.

## Billing rail: Stripe deferred (#467 decision, 2026-12-27)

Decision recorded: **no Stripe integration in this wave**
(BOOP-177 stays gated). The billing page renders the
ladder, the effective price, the tenant's mode and
allowance, and month-to-date spend from live telemetry;
invoices remain an explicit empty state. Revisit trigger:
the first self-serve paying tenant who must pay without
operator handling. Until then prices are operator-managed

- which is also why the grandfather override is a plain
  column, not a subscription object.

## How the ladder maps onto the tenants table

| `tenants` column         | Free -> Enterprise source                                                                                                                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plan`                   | `PlanSpecFor(plan)` - onboarding stamps `free` or `team` per the #462 eligibility rule, the homelab seed stamps `team`                                                                                                                                                                                                         |
| `price_override_usd`     | NULL = ladder price; set only for grandfathered migrated tenants (#461)                                                                                                                                                                                                                                                        |
| `billing_mode`           | `platform` (bundled allowance, hard stop) or `byok` (tenant's own key); Free always resolves to `byok`. New paid tenants default `platform`; migrated tenants with a key/profile default `byok` (#464, migration v84)                                                                                                          |
| `priority_class`         | Stamped from the spec; read per-webhook by the BOOP-21 resolver onto the Job's `priorityClassName`                                                                                                                                                                                                                             |
| `daily_review_limit`     | Deprecated (BOOP-383); retained for schema compatibility with no receiver reader or writer                                                                                                                                                                                                                                     |
| `monthly_review_limit`   | 0 on every tier (unset, not enforced); surfaced on the billing page                                                                                                                                                                                                                                                            |
| `storage_quota_gb`       | PVC size the BOOP-14 onboarding controller requests per repo                                                                                                                                                                                                                                                                   |
| `max_concurrent_reviews` | How many reviews the tenant may have in flight at once (BOOP-551). 0 reads as the plan's default: free 1, team 3, business 6, enterprise 12. -1 reads as no limit at all. Consulted only in the isolated mode, where it replaces the per-repo Lease as the admission control. Resolved inside the transaction that enforces it |

The ladder source is
`apps/receiver/internal/store/pricing.go`; the billing page
(`/t/<slug>/billing`, BOOP-42) reads the limits from the
tenant row via `GET /api/tenants/<id>` - no separate
endpoint. The limits themselves come from `PlanSpecFor`.

## Persona tier floor (BOOP-48)

Personas carry a `tier_min` (default `free`). A tenant can
only pick a persona whose floor its plan covers - a
`team` persona is invisible to a `free` tenant's picker,
and a raw PATCH that names one 422s. The same gate shape
governs the tier ceilings below.

## Packet ceilings (BOOP-1370)

A **packet** is one contract or behavior reviewed under one
concern bundle. A bundle is a named group of catalog skills
that answer the same question kind - "what can fail here?",
"does the documentation match the code?" - so a packet
carries the whole bundle, not one skill: every skill that
answers that one question, read over that one scope.

Each tier carries a `max_packets_per_review` ceiling
(`tier_skill_quotas`): free 3, team 5, business 8,
enterprise 12. The receiver can resolve the tenant's packet
set - the concern bundles the tier may dispatch,
tier-eligible and allow-listed - and #1378 puts that set
and the ceiling on the Job. The ceiling bounds how many
packets one review dispatches. Operators tune the ceiling
via `PATCH /api/admin/tiers/<tier>`.

The numbers are the ladder's, unchanged from the skill
ceilings they replace; the unit is what moved. A free
review that once ran three skills now runs up to three
packets, each with the skills of one concern, drawn from
the concerns the change actually raises.

**Interim: the packet set is not on the Job yet.** The
receiver resolves the set, but nothing calls
`ResolvePacketSet` in production; #1378 carries it. Until
then the Job carries the resolved skill set and this same
number as its skill-panel ceiling, and the runner
dispatches no packets: a free review still caps its panel
at three skills. The budget above is what the tier buys
once the packet dispatch ships; the numbers did not move
when the unit did, so no review runs more today than it
did before.

**The ceiling bounds the packets, not the set.** The set
is every concern the catalog has that the tier may run,
and the catalog is larger than the smallest ceiling. A
review picks its packets out of the set and stops at the
ceiling, so a tier whose catalog holds more concerns than
its ceiling runs fewer concerns per review, never more.

**The always-on concerns spend the ceiling first.** The
catalog marks two bundles always-on: `maintainability`
(for api, behavior, and data contracts) and
`documentation` (for docs contracts). They apply to every
contract of the kinds they cover, so a review that touches
a code contract spends a packet slot on maintainability
whatever the plan assigned, and a review that touches
documentation spends one on documentation. A free review
that touches both therefore holds two of its three packets
for the mandatory concerns and one for the plan's
assignment. A change that needs more packets than the tier
buys is the plan's decision, and the plan says so rather
than dropping coverage silently.
