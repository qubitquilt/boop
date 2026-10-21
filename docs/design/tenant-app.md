# Tenant app

> `app.booppr.com` — `apps/web-tenant`. Where a tenant's members live:
> runs, findings, reports, billing, and settings. Implements BOOP-37
> through BOOP-42. Every screen consumes the
> [styleguide](./styleguide.md); only page-specific layout and flow
> live here.
>
> **Revision 4** adopts the `AppShell` (234px sidebar + main pane) on
> the violet + mint identity, in both themes. The prior light chrome
> is gone. The shell is `TenantShell` in
> [`apps/web-tenant/src/app/_components/tenant-shell.tsx`],
> which mounts `AppShell` from
> [`packages/ui/src/app-shell/`](../../packages/ui/src/app-shell/).

## Roles

| Role     | Can                                                                             |
| -------- | ------------------------------------------------------------------------------- |
| `member` | read everything; submit feedback; trigger "Review now"                          |
| `admin`  | everything member can + settings write, members, repos, secrets, billing portal |

`<RoleGate>` hides admin-only nav items from members entirely (no
disabled-menu teasing).

## App shell

```
┌──────────┬─────────────────────────────────────────────┐
│ ▣ acme   │  Home · acme                    actions…    │
│          ├─────────────────────────────────────────────┤
│ ⌂ Home   │                                             │
│ 〰 Runs   │              page content                   │
│ ⑂ PRs    │                                             │
│ 〽 Reports│                                             │
│ ⌸ Billing│                                             │
│          │                                             │
│ WORKSPACE│                                             │
│  Persona │                                             │
│  Models  │                                             │
│  Skills  │                                             │
│  Budget  │                                             │
│  Runner  │                                             │
│  Setup   │                                             │
│  Secrets │                                             │
│  Repos   │                                             │
│  Members │                                             │
│  Audit   │                                             │
│          │                                             │
│ ▨ Monthly│                                             │
│   reviews│                                             │
│ ──────── │                                             │
│ ◍ alice  │                                             │
└──────────┴─────────────────────────────────────────────┘
```

- **Sidebar (234px, `AppShell`):** the workspace switcher at the top
  (the `boop-mark.png` on its fawn disc, tenant name, subtitle,
  chevron), then the primary nav — Home, Runs, PRs, Reports, Billing —
  then a `WORKSPACE` section — Persona, Models, Skills, Budget, Runner,
  Setup, Secrets, Repos, Members, Audit. `<RoleGate>` hides the
  admin-only items from members entirely (no disabled-menu teasing).
  Below 900px it collapses to a 60px icon rail with the labels,
  section header, and usage card hidden — see
  [styleguide §5.1](./styleguide.md#51-breakpoints).
- **Active item:** `--boop-surface-2` fill with a 1px inset
  `--boop-border-strong` ring and `--boop-fg-strong` text. The active
  key is derived from the path, so the sidebar tracks the URL without
  per-page wiring.
- **Usage card:** pinned above the user row — monthly reviews as a
  percentage, a `SpendingBar`, and a detail line. Omitted when the
  layout has no usage figure to report.
- **User row:** avatar, name, subtitle at the bottom of the sidebar.
  The theme toggle sits in the topbar, not here — it is a global
  control, not a per-workspace one.
- **Topbar (59px, `Topbar`):** eyebrow + chevron + page title on the
  left, page actions on the right, `--boop-surface-2` fill over a
  1px `--boop-border` bottom edge. The `AppShell` has no top bar of
  its own — `/login` and `/signup` render without the sidebar at all,
  and `/t/[slug]/…` wraps everything in `TenantShell`.
- **Page content:** one primary action per page
  ([styleguide §7.1](./styleguide.md#71-the-component-set)).

## `/login`

Single centered card, 400px: the square brand mark,
"Sign in to BoopPr", one `Continue with GitHub` button. `?return=`
round-trips through OAuth (BOOP-37). A signed-in user hitting
`/login` redirects to their last tenant's home.

`/login` sits outside `TenantShell` — no sidebar, no topbar. The
root layout is chrome-free precisely so this card can stand alone.

- **No-tenants state:** the card swaps to "You are not a member of any
  BoopPr organization yet." + `Create one` (→ `/signup`) + a note:
  "Ask your admin to invite your GitHub login."

## `/t/<slug>/home`

The 30-second answer to "is Boop working, and what happened lately."

- **Four `<KpiCard>`s:** Reviews today (vs yesterday), Success rate
  (7d), Cost this month (vs plan), Active members.
- **Recent runs:** last 10 runs as a table — status badge, repo#PR in
  `code`, title truncated at 60ch, author avatar, duration, cost,
  relative time. Row click → run detail.
- **Onboarding checklist** card pinned on top until dismissed or
  complete (see [signup §step 6](./signup.md#step-6--landing-on-tslughome)).
- **Empty state (no runs yet):** 🐾 "No reviews yet. Open a PR in an
  installed repo — Boop posts in one to three minutes." + `Open
GitHub` button.

## `/t/<slug>/runs`

The full history. Cursor-paginated table (50/page) over the home
table's columns, plus:

- **Filter bar:** repo select, status select, `Mine` toggle (joins
  `prs`), `Triggered by me` toggle, `<TimeRangePicker>`.
  Filters compose; the URL carries them (`?repo=api&status=failed`)
  so a filter view is shareable.
- **Row:** the PR title as the heading, `owner/repo#PR` beneath it
  as the sub-heading, status, author, model, findings count broken
  down `1🔴 2🟡 3🟢` (dots + counts), cost, duration, started.
- **Empty (filter) state:** "No failed runs in this window. Good
  stretch." + `Clear filters`.

## `/t/<slug>/runs/<id>` — run detail

The deepest screen. Header + six tabs (BOOP-38).

**Header bar:** repo#PR + title (link to GitHub), branch, author,
`<RunStatusBadge>`, review number (`re-review #2`), model, cost in
`code`, started→ended, and a `Rerun` ghost button (confirm modal;
rate-limited reply explains the daily cap when hit).

| Tab           | Content                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Summary**   | `<ReviewSummary>` rendering Boop's posted summary, + a `View on GitHub` link. Below: the `<Timeline>` of the run's stages with per-stage durations.                                                                         |
| **Findings**  | Table of every finding: tier (`<FindingRow>`), lens, `path:line` (link to the inline comment on GitHub), rationale, status badge (`posted` / `rejected` / `filtered`). Rejected rows show the kill-filter reason on expand. |
| **Telemetry** | Per-stage table: stage, model, prompt/completion tokens, cost, cache-hit %. STE polish panel: iterations + final drift count.                                                                                               |
| **Artifacts** | Table: kind, size, sha256 (mono, truncated), `Download` — mints a 5-minute presigned URL on click.                                                                                                                          |
| **Feedback**  | Existing feedback list (rating, category, comment, finding chips, author, time) + `<FeedbackForm>`. Submit appends without reload.                                                                                          |
| **History**   | Re-run lineage: this run's parent ↑ and superseding runs ↓ as linked rows with SHAs.                                                                                                                                        |

- **Failed run:** the summary tab leads with the error tail in a
  sunken well (`--boop-bg` inside a bordered `--boop-surface`) +
  `Rerun` primary action.
- **In-flight run:** the timeline animates (👃 pulsing); tabs that
  need finished data show skeletons. Poll every 5s; stop on terminal
  state.

## `/t/<slug>/prs`

Tracked PRs across the tenant's repos: the PR title as the row's
heading, `owner/repo#number` beneath it as the sub-heading, status
badge (`open`, `merged`, `closed`), author, last Boop review
(status + age), and a **`Review now`** button per open row
(BOOP-42). Clicking → inline spinner on the button → toast "Boop is
on the case 🐾" → the row's last-review cell updates to `running`.

- Dedup reply ("Already sniffed `a1b2c3d`") renders as a neutral
  toast, not an error.
- Filters: repo, author, status.

## `/t/<slug>/reports`

`<TimeRangePicker>` on top drives four chart cards: **By model**, **By
lens**, **By user**, **By repo**. Each card: bar or donut + a compact
`<CostTable>` under it + `Export CSV` (ghost). Charts use the
styleguide semantic palette only — no chart-rainbow.

## `/t/<slug>/billing`

- **Plan card:** tier name, price, priority, daily cap, storage; for
  the tenant admin a `Manage payment` link (Stripe portal stub →
  "available soon" modal until BOOP-26).
- **Usage MTD:** progress bar of reviews this month vs the planned
  volume; today's count vs the daily cap as a second, thinner bar.
  Bar turns `followup` at 80%, never red — the cap is a ceiling, not
  a failure.
- **Invoices:** table (period, reviews, amount, status, PDF link).
  Empty state: "No invoices yet. Billing starts with your first paid
  month."

## `/t/<slug>/audit`

Tenant-scoped audit log: time, actor (avatar + login), action chip
(`config.persona.update`, `member.invite`, …), target, result badge.
Filters: actor, action, time range. Row click → modal with the full
event JSON (mono, collapsible). `Export CSV` top-right.

## `/t/<slug>/settings/*`

Settings has its own sub-nav (a wrapping row under a `Settings`
heading, inside the content area): Persona, Models, Skills, Budget,
Runner, Setup, Secrets, Repos, Members, then an `Audit log →` link
out. The whole segment is admin-gated — a member sees
"Admins only — your membership in `<slug>` is a member role." and no
nav. Most pages are a `<ConfigForm>` with the sticky save bar.

### Persona

Form: name, voice, signature, vocabulary (tag input), sample lines.
Right-hand live preview (40%): "Here is what a good catch sounds like
with this persona" — a rendered sample comment using the form's
current values. Save → confirmation toast "Persona saved. The next
run uses it."

### Models

Table per pipeline stage (walkthrough, classify, each expert slot,
narrate, ste-polisher): model dropdown (OpenRouter catalog),
temperature slider (0–1, 0.05 steps), max-tokens input. `Test
connection` per row (spinner → ✓ / error line). `Use defaults` ghost
resets the whole table (confirm modal).

### Skills

The 28-skill catalog as toggle cards: skill name, one-line
description, tier floor, enable switch. Rows come from `/api/skills`
— the same source the runner's ConfigMap renders from — and toggling
PATCHes `default_skill_set`. Custom lenses (BOOP-341) are
`{name, prompt}` entries plus an optional per-lens `model` and
`temperature`, added into `custom_skills` behind a name + prompt +
model + temperature form, with inline editing of the per-lens
overrides on each saved row. Blank model/temperature means "inherit".
The form warns when the authored lenses meet the plan's dispatch
ceiling, because lenses past it do not run.

Note the naming: the screen and the API say **skills**. Earlier
revisions of this spec said "lenses"; the rename is done in code and
the old vocabulary is gone.

### Budget

Monthly USD cap input, alert thresholds (% chips at 50/80/100),
on-cap behavior radio (`pause` / `continue` / `continue + bill
overage` — each with a one-line plain-language consequence). Current
usage bar read-only on top.

### Runner

Image source select (`stable` / `latest` / pinned tag with digest
display), CPU/memory request+limit inputs, active deadline, per-stage
timeouts. A warning line when values exceed the tier's envelope.

### Setup (`.boop/setup.yaml`)

Code editor (mono, line numbers) + `Validate` (parses and lints
against the JSON schema; errors list inline with line links) +
`Test on a sample PR` (kicks a setup-only Job, links to the run).

### Secrets

OpenRouter key as `<SecretInput>` (fingerprint + rotation stamp once
set). GitHub App credentials read-only (App ID, installation ID, key
fingerprint). Every write lands in the tenant audit log.

### Repos

Table: repo, status badge (`provisioning` / `ready` / `stale`), last
synced SHA, size, LFS toggle, actions (`Re-sync`, `Remove` — remove is
a type-the-name confirm). `Add repo` button opens the repo picker
(repos the GitHub App can see). Adding kicks PVC provisioning; the
row shows `provisioning` until `ready`.

### Members

Table: avatar, login, role select, added, last seen, actions.
`Invite by GitHub login` input on top. Removing the last admin is
blocked client- and server-side with the reason stated: "Every
organization keeps at least one admin."

## Cross-cutting states

| State                    | Pattern                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- |
| Loading (page)           | skeleton of the page's own shape — never a bare spinner                             |
| Loading (action)         | button spinner + label stays; no double-submit                                      |
| Error (page)             | `EmptyState` with what broke + `Retry`; 5xx includes the request ID                 |
| Error (save)             | inline field errors; the save bar stays dirty                                       |
| Rate limited (daily cap) | toast: "Daily review cap reached (5 for Solo). Resets 00:00 UTC." + link to billing |
| Offline                  | top banner: "Connection lost. Reading cached data."                                 |

## Key flows

**Trigger a review from the app.** PRs → `Review now` → toast → the
runs list gains a `pending` row → row flips `running` → `succeeded`.
Total clicks: 1.

**React to a bad finding.** Run detail → Findings → find the row →
Feedback tab → rating + "wrong" + comment → submit → row shows the
feedback chip. The feedback lands in `review_feedback` for the
narrator's future passes.

**Tune the voice.** Settings → Persona → edit sample lines → watch
the preview → save. Next run uses it. No deploy, no ticket.
