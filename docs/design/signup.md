# Signup and onboarding

> The funnel from **Get Boop** to the first review on a real PR.
> Target: under five minutes, zero human contact, zero screens that
> ask for information GitHub already knows.

## The funnel

```
landing [Get Boop]
   │
   ▼
1. /signup ─────────── GitHub OAuth (platform account)
   │
   ▼
2. /signup/org ─────── name the tenant, pick the slug
   │
   ▼
3. /signup/plan ────── pick a tier (default Solo)
   │
   ▼
4. GitHub ──────────── install the tenant's BoopPr app, pick repos
   │
   ▼
5. /signup/done ───────── we build the tenant (app, webhook, storage)
   │
   ▼
6. /t/<slug>/home ──── landing checklist: "open a PR"
```

Two decisions drive this shape:

- **GitHub is the only identity.** A tenant member is a GitHub user;
  tenant membership is managed in-app (BOOP-41). No email/password,
  no magic links, no email verification step.
- **Payment is not a gate at launch.** Plan selection records the
  tier; Stripe lands later (BOOP-26 stub). The funnel must not have a
  dead "coming soon" screen — the plan step collects intent and moves
  on. When Stripe ships, a billing-setup step inserts between steps 3
  and 4 without changing the rest.

- **Implemented flow (`/signup` & `/signup/done`):** both pages use
  `@boop/ui` `Surface`, `BoopMascot`, `Alert`, and consistent `BoopPr`
  branding. `/signup` states honestly that installing the GitHub App
  creates the workspace immediately and places it in the activation
  queue — users can sign in right away to configure repos, knowledge,
  and settings while activation completes (no unwired email promise).
  `/signup/done` polls for the install webhook and provides **Try again**
  and **Go to sign in** recovery actions if polling fails or times out.

## Step 1 — `/signup`

```
┌────────────────────────────────────┐
│          [vector pug]              │
│      Get Boop on your repos.       │
│                                    │
│   [ Continue with GitHub ]         │
│                                    │
│   You will pick a plan next.       │
│   No card today.                   │
└────────────────────────────────────┘
```

- One button. OAuth scopes: `read:user`, `read:org` (the org list
  feeds step 2's picker).
- Already signed in (valid `boop_session`) → skip to the tenant
  switcher: existing tenants listed, plus a **New organization** row
  that enters step 2.
- **State — no tenants after OAuth:** the switcher shows the
  empty state ("No organizations yet. Create one.") and routes into
  step 2. This is the BOOP-37 "no tenants" case.

## Step 2 — `/signup/org`

```
┌────────────────────────────────────────────┐
│  Name your organization                    │
│                                            │
│  Display name   [ Acme Corp            ]   │
│  URL slug       [ acme                 ]   │
│                 app.booppr.com/t/acme      │
│  GitHub org     (•) acme-corp              │
│                 ( ) my personal account    │
│                                            │
│                          [ Continue ]      │
└────────────────────────────────────────────┘
```

- Display name free text; slug auto-derived (lowercase, hyphens,
  3–32 chars) and editable once.
- Slug field validates on blur: availability check against the
  tenants table; taken → inline error + a suggestion (`acme-2`).
- GitHub org radio lists the user's orgs from the OAuth scope; the
  choice pre-fills step 4's install target.
- **Edge — slug race:** two signups claim `acme` in the same minute.
  The POST re-checks; the loser gets the inline error, not a 500.

## Step 3 — `/signup/plan`

The pricing cards from [landing §6](./landing.md#section-6--pricing),
compressed to the facts, with the query param pre-selecting
`?plan=<tier>`. One change from the landing grid: each card shows the
burst cap line ("5 reviews a day, every day, included") so the limit
is read before money is involved.

- Default selection: **Solo**.
- **Enterprise** swaps the button for `Talk to us` (mailto) and exits
  the funnel — enterprise tenants are provisioned by a platform admin
  from the admin app.
- Continue → creates the tenant row (`plan` stamped, status
  `provisioning`) and hands off to GitHub.

## Step 4 — GitHub App installation (off-site)

The receiver provisions the per-tenant GitHub App (BOOP-23) and
redirects to GitHub's install flow:

`https://github.com/apps/<tenant-app-slug>/installations/new`

- The user picks the org (pre-selected from step 2) and repos
  (`All repositories` or a subset). Both are fine; the app handles
  repo additions later from **settings → repos**.
- GitHub redirects back to `/signup/done?installation_id=…` — the
  App's **setup URL**. See
  [secrets.md](../secrets.md#github-app-setup-walkthrough) for the
  value to register. The page polls
  `GET /api/signup/status?installation_id=…` until the tenant row
  lands, then hands off to `/auth/tenant/<slug>/login`.
- **Edge — user abandons on GitHub:** the tenant row stays in
  `awaiting_install`. The next login lands on a resume screen
  ("Finish installing Boop") instead of the funnel start. The resume
  screen is step 4 with a `Reinstall / continue` button, nothing else.
- **Edge — zero repos selected:** allowed. The provisioning screen
  completes and the home checklist leads with "Add a repo" instead of
  "Open a PR."

## Step 5 — `/signup/done`

> **Design intent, not shipped.** The route is real and the
> App's setup URL points at it, but the page shipped as a
> flat polling card (`apps/web-tenant/src/app/signup/done/page.tsx`),
> not the vertical timeline below. What exists today: it polls
> `GET /api/signup/status?installation_id=…` every 2.5s for up to
> 5 minutes, shows elapsed seconds while waiting, and on
> `ready:true` renders a "Continue with GitHub" button into
> `/auth/tenant/<slug>/login`. There is no per-step timeline, no
> retry, and no auto-advance — the user clicks through. Close the
> gap with a ticket before treating the sketch below as a spec.

```
┌────────────────────────────────────────────┐
│  Setting up your Boop…                     │
│                                            │
│  ✓ GitHub App installed                    │
│  ✓ Webhook route live                      │
│  ● Preparing repo storage   (spinning)     │
│  ○ First-run check                         │
│                                            │
│  This takes about a minute.                │
└────────────────────────────────────────────┘
```

- A vertical `<Timeline>` of the provisioning steps, polled every 3s
  from the tenant status endpoint. Steps mirror the real work:
  app install recorded → `IngressRoute` created → per-repo PVCs
  provisioned (BOOP-14) → smoke check.
- No skip button. Progress is real; fake progress bars are banned
  (styleguide principle 5).
- **Failure:** the failed row turns `blocking` red, text says what
  broke ("Storage for repo `api` did not come up") with one
  `Retry` button. Retry resumes from the failed step, not from zero.
  Two failures surfaces `Contact support` with the run ID prefilled.
- Completion auto-advances to the tenant home after a 1s success state
  (a lucide check icon).

## Step 6 — landing on `/t/<slug>/home`

The home page renders normally (KPI cards will be zeros) plus an
onboarding checklist card pinned at the top:

```
┌──────────────────────────────────────────────┐
│ [vector pug] Boop is in. Two things left:    │
│                                              │
│  ✓ Install the GitHub App                    │
│  ☐ Add a repo            → settings → repos  │
│  ☐ Open a PR. Boop reviews it in minutes.    │
│                                              │
│                       [Dismiss for now]      │
└──────────────────────────────────────────────┘
```

- Checklist items deep-link to the relevant screen; items check
  themselves off from real state (repo `ready`, first run `succeeded`).
- Dismiss hides the card for that member only; it re-appears if the
  first run has not happened in 7 days.
- When the first review lands, the checklist collapses into a toast:
  "First review delivered. See it on the runs page." with a lucide check icon.

## Edge cases and rules, collected

| Case                                       | Behavior                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Signed-in user with tenants hits `/signup` | Redirect to tenant switcher; `New organization` row available                                                                  |
| OAuth callback error (user denied)         | Back to step 1 with a one-line notice: "We need GitHub sign-in to work."                                                       |
| Slug taken                                 | Inline error + suggestion, no page reload                                                                                      |
| Install abandoned                          | Tenant row in `awaiting_install`; login lands on resume screen                                                                 |
| Member of a tenant signs up again          | Switcher shows their tenants; cannot create a duplicate tenant for an org that already has one (server check on GitHub org ID) |
| Provisioning fails twice                   | `Contact support` with tenant ID + step prefilled                                                                              |
| Enterprise path                            | Exits at step 3 to mailto; admin provisions from the admin app                                                                 |

## What the funnel never does

- Ask for an email address (GitHub provides one).
- Ask for a credit card (until Stripe lands, and then after install).
- Show a "verify your email" interstitial.
- Offer a sandbox or demo tenant. The demo is the sample review on the
  landing page; the product is the product.
