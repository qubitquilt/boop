# Super-admin app

> `admin.booppr.com` — `apps/web-admin`. The operator's cockpit: every
> tenant, the platform's health, billing, and the levers (pause,
> override, offboard). Implements BOOP-36, BOOP-43, BOOP-44.
> Read-heavy by default; every write is deliberate and audited.
>
> **Revision 4** adopts the `AppShell` (234px sidebar + main pane) on
> the violet + mint identity, in both themes. The prior light chrome
> is gone. `AdminShell` in
> [`apps/web-admin/src/app/_components/admin-shell.tsx`] mounts
> `AppShell` from
> [`packages/ui/src/app-shell/`](../../packages/ui/src/app-shell/)
> at the root layout, with `AdminTopbar` in the main pane. The theme
> starts dark and the choice persists; the system preference is
> deliberately not consulted, and the standalone login and error pages
> carry a corner theme toggle.

## Audience and auth

Platform admins only. Sign-in is GitHub OAuth via `/auth/admin/login`;
the callback requires ownership of the `qubitquilt` org and issues
`boop_admin_session` (distinct cookie from the tenant app so the two
never collide). Middleware gates every route except `/login`.

- **Non-owner GitHub user:** a 403 page rendered by the receiver —
  "Not a platform admin." No nav, no data. The non-admin path never
  reaches this app.
- The app assumes a hostile reader: everything a platform admin does
  lands in the platform audit log with their identity.

## App shell

Same chrome grammar as the tenant app
([styleguide §7](./styleguide.md#7-components)), tuned for operators:
dark + lavender canvas by default, denser tables, and a hardcoded
`boop admin` / `Platform` workspace identity in place of a tenant
switcher. There is no usage card: platform billing is its own page, not
a sidebar widget.

```
┌──────────┬───────────────────────────────────────────────┐
│ ▣ boop   │  Platform · {page}                 actions…    │
│   admin  ├───────────────────────────────────────────────┤
│          │                                               │
│ ≣ Tenants│               page content                    │
│ 〰 Metrics│                                               │
│ ▤ Audit  │                                               │
│ ⌸ Billing│                                               │
│          │                                               │
│ PLATFORM │                                               │
│ ⚙ Settings                                               │
│ ⚑ Feature flags                                          │
│ ↻ Secret rotation                                         │
│ ◍ Persona preview                                         │
│          │                                               │
│ ──────── │                                               │
│ ◍ PA     │                                               │
└──────────┴───────────────────────────────────────────────┘
```

- **Sidebar (234px, `AppShell`):** grouped navigation preserving every
  `data-testid="boop-nav-*"` anchor:
  - **Primary (`Operations`):** Overview (`/`), Tenants, Queue, Runs, System
  - **`Analytics & Governance`:** Metrics, Retrospectives, Billing, Audit
  - **`Platform`:** Runner profiles, Feature flags, Settings
    Below 900px it collapses to a 60px icon rail with a mobile `Sheet`
    drawer trigger.
- **Topbar (59px):** clickable breadcrumbs on the left; actions, the `⌘K`
  Command Palette trigger (including Secret rotation, Persona preview,
  Brand kit, and Platform admins), and the `?` Operator guide drawer
  (`AdminHelpDrawer`) on the right.
- **Branded boundaries:** `error.tsx`, `global-error.tsx`, `not-found.tsx`,
  and `loading.tsx` match the tenant console.
- **Persistent Settings sub-nav:** `/settings/layout.tsx` renders a compact
  horizontal pill strip linking Overview, Runner profiles, Feature flags,
  Admins, Secret rotation, Persona preview, and Brand kit.
- **Tenant 360° (`/tenants/<id>`):** URL-synced `?tab=` tabs (`overview`,
  `config`, `flags`, `secrets`, `repos`, `members`, `billing`, `runs`,
  `reports`, `audit`, `danger`), `PageHeader` with live paused/active
  badge refresh on Danger zone actions, inline Feature flags tab,
  clickable Run/PR links, `<Skeleton>` loading states, and clickable
  Stripe Dashboard links.
- **`/`** renders the Platform overview (`PageHeader`, 4 KPI cards, and
  quick links including Queue and Retrospectives).

## `/login`

A full-screen centered column, 420px wide: a corner theme toggle, the
vector pug head beside the `BoopPr admin` / `Platform` lockup, and a
`Surface` titled `Sign in` with the subtitle `GitHub org owners only`.
The copy asks for a GitHub account and says you must own the BoopPr
organization; the one action is `Sign in with GitHub`. No tenant
context, no signup link: this door is not for customers. The page
renders outside the `AppShell`: `AdminChrome` returns it bare, so there
is no sidebar and no topbar.

## `/tenants`

The fleet at a glance. `<CostTable>`-style grid, one row per tenant:

| Column        | Notes                                                         |
| ------------- | ------------------------------------------------------------- |
| Tenant        | display name + slug (`code`), click → detail                  |
| Plan          | badge (Solo / Power Solo / Team / Enterprise)                 |
| Status        | badge: `active`, `provisioning`, `awaiting_install`, `paused` |
| Repos         | count                                                         |
| Reviews today | vs daily cap (`3 / 5`), cap-hit tenants flagged               |
| Cost MTD      | mono, right-aligned                                           |
| Created       | relative                                                      |

- Filters: status, plan, free-text on name/slug. Sortable columns.
- Row actions (kebab): View, Pause/Resume, Open danger zone.
- `+ New tenant` (top-right) — the operator-driven onboarding path
  (enterprise contracts, manual provisioning): name, slug, plan, then
  the same provisioning timeline as [signup step 5](./signup.md#step-5--signupprovisioning).
- **Empty state:** "No tenants yet. The first one usually arrives
  through booppr.com/signup."

## `/tenants/<id>` — tenant detail

Header: tenant name, slug, plan badge, status badge, created date;
right side: `Pause` / `Resume` quick action + kebab to the danger
zone. Eleven tabs (BOOP-43):

| Tab               | Content                                                                                                                                                                                                                       | Write?          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **Overview**      | The tenant's own home KPIs + recent runs, as they see them. Plus a platform-only card: priority class, cap usage, error rate, last webhook delivery.                                                                          | read            |
| **Config**        | The same `FormField`-based forms as the tenant's settings pages. When the admin's value differs from the tenant's, the field carries a `platform override` badge; saving writes an `admin.config.<field>.override` audit row. | write (audited) |
| **Feature flags** | This tenant's flag rows (tenant-wide and repo-scoped) with their enabled state, and a `Manage all flags` link to the platform table.                                                                                          | write (audited) |
| **Secrets**       | Fingerprints + rotation stamps only. Rotation triggers, never plaintext.                                                                                                                                                      | rotate only     |
| **Repos**         | The tenant's repo table + per-repo PVC status and sizes. Re-sync action.                                                                                                                                                      | re-sync         |
| **Members**       | Member list, roles, last seen. Add/remove goes through the admin API and audits.                                                                                                                                              | write (audited) |
| **Billing**       | Plan card, usage, invoices, Stripe customer link (external). Plan changes here re-stamp the tenant row per the pricing ladder.                                                                                                | write (audited) |
| **Runs**          | The tenant's runs table + a platform-only column: Job name (links to cluster logs) and queue wait.                                                                                                                            | read + rerun    |
| **Reports**       | The tenant's four report charts.                                                                                                                                                                                              | read            |
| **Audit**         | The tenant's audit log.                                                                                                                                                                                                       | read            |
| **Danger zone**   | See below.                                                                                                                                                                                                                    | destructive     |

### Danger zone

A `blocking`-bordered card at the bottom of the tab list, three
actions, each behind a type-the-slug confirm modal:

1. **Pause tenant** — receiver rejects this tenant's webhooks with
   `rate_limited`. Modal text: "Pausing stops all reviews for acme.
   Members keep read access. Billing is unaffected." Reversible —
   same card shows `Resume` when paused.
2. **Change plan** — re-stamps priority class + caps from the ladder.
   Notes the immediate effect (priority changes on the next Job).
3. **Offboard tenant** — schedules the PVC cleanup Job, removes the
   `IngressRoute` CR, archives the tenant row. Modal names every
   consequence, requires the slug, and the button reads
   `Offboard acme` — no unlabeled "Confirm".

## `/queue`

The operator's answer to "what is waiting, for whom, and how long has it
waited" (BOOP-541). Its own primary nav item beside Runs, not a filter
on the runs feed: the queue asks what the platform is doing now and
what is stuck, while the runs feed asks what happened.

The page makes three bounded reads of the receiver's cross-tenant runs
feed (`GET /api/admin/runs`, one per live status) and never queries the
orchestrator's system tables. The feed is newest-first, so each read
walks up to four 200-row pages to reach older rows before sorting them by
age descending (wait for Queued and Parked, running time for Running) and
showing at most 25. The oldest wait leads; a single page would have cut
it off before the sort. A failed section says so beside the sections
that loaded; it never erases them. The page refreshes itself every 10
seconds while the tab is visible, and carries a `Refresh` button.

| Section | What it answers                                | Last column  |
| ------- | ---------------------------------------------- | ------------ |
| Queued  | Which reviews wait for a free repository slot  | Waits behind |
| Parked  | Which reviews wait for an event                | Park reason  |
| Running | What is in flight, for contrast with the waits | Run link     |

Every section uses the same columns and the same `RunStatusBadge` as
the runs list:

| Column       | Rule                                                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Waited       | Elapsed from `enqueued_at`, never from `started_at` or `created_at`. The only coloured column.                                    |
| Running for  | Elapsed from `started_at`. Never coloured: a running Job at forty minutes is normal.                                              |
| State        | The shared operator badge and label map. An unknown state reads "No runner", never "Unroutable".                                  |
| Profile      | The runner profile that executed the run, as `ProfileBadge`.                                                                      |
| Tenant       | Links to the tenant detail.                                                                                                       |
| Repo / PR    | `owner/repo#N`, linking to the run, plus a GitHub pull-request link.                                                              |
| Final column | What the run waits behind or its park reason, each with an `Open run` link; the Running section's final column is the link alone. |

A wait past 30 minutes paints `tier-followup` amber. It never paints
red: a queue wait is a ceiling, not a failure, and the cap is a
presentation threshold in this page, not a platform setting. The cap
and the row bound are named constants beside the wait helpers; unit
tests exercise the row cap with more rows than it allows and the feed
request with its page limit, rather than only comparing the constants.

On every width the queue is a table, not a card list. Fixed percentage
tracks and wrapping cells keep it inside its card with no horizontal
scroll. Tenant, repo and PR links keep the focus ring and the shared
badge test ids. Each section's empty state names its filter ("Nothing
matches the queued filter") and says what the section would show.

## `/runs` the split view

The cross-tenant run feed: every tenant's runs over the admin runs
endpoint, with the filters in the URL so a filtered view is a shareable
link. Three parts, top to bottom:

- **KPI strip:** four numbers, all derived from the rows the page already
  fetched, never a second request: Filtered runs (`of <limit> fetched`),
  Pass rate (the succeeded share, with the succeeded count), Tokens
  processed (input tokens, abbreviated), and Window spend (USD, carrying
  the failed count when there is one). Every number moves with the
  filters above it.
- **Filters surface:** a status `ToggleGroup` (All plus the seven
  operator labels, one at a time), a `Window` `TimeRangePicker`, and a
  GET form with the Tenant `Select`, Owner, `Repo / PR #`, `Filter`, and
  `Reset filters`.
- **The split:** below `xl` the table and the inspector stack; at `xl`
  the grid is three columns wide, the runs table spans two, and the
  inspector takes the third. The table's header reads "Runs" / "Click a
  row to inspect it."

The table is a `DataTable` with CSV export (`runs.csv`) and a default
sort of `started_at` descending. Columns: Tenant (link to the tenant
detail, or `legacy`), PR (link to GitHub), Profile, Status (the operator
badge), Duration (elapsed, the waited age for a queued or parked row, or
a live running age), Cost, Tokens in, Tokens out, Model, Failure, and
Started / waited.

**A row click selects, it does not navigate.** The inspector is a
preview, not the detail:

- **Nothing selected:** the vector pug head and "Pick a run to inspect
  it."
- **Selected:** the pug head, `owner/repo#N`, the tenant and short
  commit; a verdict card (Run completed, Run failed, Run canceled, or Run
  in progress) with the duration and the failure text when the run has
  one; rows for Status, Profile, Model, Tokens (in / out), Cost, and
  Started / waited; and a footer, "The full trace lives on the run page.",
  with an `Open the run` link.

## `/runs/<id>`

The full trace. The header is a `Surface` titled by the run id and
sub-titled `owner/repo#PR · <short commit>`, carrying the operator
`RunStatusBadge`, the `ProfileBadge`, a tenant link (or `legacy run`), a
GitHub PR link, the started / ended / duration line, a `stalled?` chip
when a running run's last heartbeat is more than 90 seconds old (or
absent), the failure class and error tail, lineage chips (`parent`,
`superseded by`), and a link to the tenant page for the run's findings
and feedback. The tabs
are Overview, Timeline, Telemetry, Artifacts, and Log: artifacts and logs
are operator surfaces, which is why the tenant console has neither.

## `/metrics`

Platform health, `<TimeRangePicker>`-scoped (BOOP-44):

- **KPI row:** runs today, success rate, p50/p95 review latency,
  cost today, queued Jobs.
- **Runs/day by status** time series (stacked bars in the status
  palette).
- **Per-tenant leaderboard:** top 10 by volume and by cost, each row
  a link to the tenant detail.
- **Error budget panel:** 30-day success target vs actual, burn-down
  line.
- **Model mix:** donut of tokens by model.

`/metrics/series` and `/metrics/errors` are the deep dives: custom
ranges, per-stage latency breakdowns, and the failure table (run, PR,
stage, error tail, link to logs).

## `/audit`

Platform-wide audit log. Same grammar as the tenant audit page
(actor, action chip, target, result, time), plus a **tenant filter**
and cross-tenant targets (`tenant:acme`, `platform`). Row modal shows
the full event. `Export CSV`.

## `/billing`

Per-tenant billing overview: table of tenants × plan × usage MTD ×
projected invoice × margin (revenue vs the per-run cost from
`/api/stats` — the number [pricing.md](../pricing.md) says to
re-validate). Stripe customer links per row. A totals footer:
MRR, COGS, gross margin %.

## `/settings/*`

Sub-nav: Admins, Feature flags, Secret rotation, Personas. The
sidebar exposes Settings, Feature flags, Secret rotation, and
Persona preview; Admins is reachable from the Settings index.

### Admins

Platform-admin list (avatar, email, added, last seen) + `Invite admin`
by email. Removal is a type-the-email confirm; the last admin cannot
be removed (same rule as tenant members).

### Feature flags

Table keyed `(tenant, flag)`: flag name, tenant, enabled toggle,
rollout % slider, updated-at. Toggling writes an audit row; the
runner reads the resolved set on the next Job (BOOP-44). Default
view groups by flag; a per-tenant view groups by tenant.

### Secret rotation

Read-only status table: every platform secret (webhook secret, app
key, OpenRouter key, session JWT secret, job-token secret) with
fingerprint, age, and rotation cadence. Overdue rows in `followup`
amber with a runbook link (→ docs/operations.md).

### Personas

The persona pool CRUD (BOOP-48 forward ref): list of persona entries
(the curated flourish pool), edit screen, and the **`Preview` button**
— composes a fake walkthrough + diff, asks the LLM for a one-finding
response under the proposed persona, and renders the result inline so
the admin reads what the model would actually post before saving.

## `/retrospectives`

Three tabs over the retrospective loop: **Runs**, **Patterns**, and
**Stratum health**. Runs is one row per analysed run, with the
stratum first because it changes what a number means. Stratum health
is computed from the loaded page, so a stratum with no rows shows
zeros rather than disappearing.

**The rollup tab says "Patterns", not "Themes" (BOOP-545).** The
factory's theme is a product area — a grouping the coding foreman and
the learning runner share — and the retrospective rollup is a
different thing entirely: a signature, a subsystem, and how often the
signature recurred across runs. Two different things under one word
reads as one concept, so the screen says "pattern" and the API keeps
its names: `/api/admin/retro-themes` and `RetroTheme` are unchanged,
so no consumer breaks.

A pattern is evidence to read, never a decision to apply. Clicking a
signature narrows the Runs tab to the retrospectives that produced
observations: those are the rows that can carry a signature. The narrow
is by observation count, not by signature, because the Runs payload
carries no signature mapping and the rollup carries counts and one
sample run rather than the run list. Which runs carry a signature is
the retrospective's own detail read.

## Cross-cutting rules

- **Every write audits.** If an action does not produce an audit row,
  it does not ship. The UI shows the audit consequence on destructive
  confirms ("This will be logged as admin.tenant.pause").
- **Read-only by default.** Tabs that mirror tenant screens are read
  views unless the admin deliberately edits; save bars on the admin
  config tab are `accent`-bordered and labeled
  `Save platform override`, never just "Save."
- **Tenant context is always visible.** Once inside `/tenants/<id>`,
  the header slug stays on screen on every tab — no "which tenant was
  this" moments during an incident.
- **Empty platform** (fresh deploy): every page renders its empty
  state with the next action; the seeded homelab tenant is the
  reference data for the first login.

## Key flows

**Pause a misbehaving tenant.** Tenants → kebab → Pause → type `acme`
→ done. Receiver rejects the next webhook in seconds. Audit row
written. Three clicks, one typed confirm.

**Override a tenant's model.** Tenant detail → Config → walkthrough
model → change → field shows `platform override` → `Save platform
override`. Next Job picks it up; the tenant sees the badge on their
own settings page (transparency — the tenant always sees when the
platform overrode them).

**Investigate a cost spike.** Metrics → leaderboard by cost → tenant
→ Runs tab → sort by cost → open the run → telemetry tab → per-stage
tokens. No tab-hopping outside the app.
