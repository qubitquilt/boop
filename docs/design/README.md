# BoopPr — Web design

> The styleguide, the user flows, and the page-by-page UX spec for
> everything a human sees in a browser: the public site, the signup
> funnel, the tenant app, and the super-admin app.

Status: **active**. The web apps are ticketed as BOOP-277 through
BOOP-287; this directory is the design contract those tickets
build against. The UI redesign stack
(`.openchamber/redesign-plan.md` + the 5 stacked PRs off
`redesign/ui-prototype-bootstrap`) carries the implementation.

## The three surfaces

| Surface | URL (prod) | App | Audience | Auth |
|---|---|---|---|---|
| Public site | `booppr.com` | `apps/web-site` (:3003) | anyone | none |
| Tenant app | `app.booppr.com` | `apps/web-tenant` (:3002) | tenant members | GitHub OAuth, `boop_session` |
| Admin app | `admin.booppr.com` | `apps/web-admin` (:3001) | platform admins | SSO (OIDC), `boop_admin_session` |

One product, three front doors. The public site sells. The tenant
app is where customers live. The admin app is where we run the
platform. All three share the same dark + lavender visual language
(see [styleguide.md §0](./styleguide.md#0-design-direction)).

## Design principles

1. **The site reads like Boop talks.** Short sentences. Plain verbs.
   No marketing adjectives. The [voice contract](../product.md#voice-contract-what-boop-will-never-say)
   that governs Boop's PR comments governs the website too. A landing
   page full of "seamless, robust, cutting-edge" would betray the
   product on first contact.
2. **Show the product, not a picture of the product.** The hero is a
   real Boop review comment, rendered as it appears on GitHub. No
   stock illustrations, no abstract gradient mesh, no fake dashboard
   mockups with lorem ipsum.
3. **Dog, lightly.** The pug persona is seasoning, not the meal — the
   same rule the narrator follows. 🐾 in the chrome. A bone on the
   success states. Never inside a data table, never inside a finding.
4. **Data is the interface.** The apps are tables, badges, and forms.
   Boop's users are developers; density beats decoration. Every screen
   answers its question above the fold.
5. **Honest states.** Empty states say what to do next. Error states
   say what broke and who can fix it. Loading states say what is
   happening. No spinners without words.

## Read order

1. [styleguide.md](./styleguide.md) — brand, color, type, components,
   voice. The tokens every screen consumes.
2. [landing.md](./landing.md) — the public site: sections, copy,
   wireframes.
3. [signup.md](./signup.md) — the onboarding funnel from "Get Boop" to
   the first review.
4. [tenant-app.md](./tenant-app.md) — the tenant-facing app, page by
   page.
5. [admin-app.md](./admin-app.md) — the super-admin app, page by page.
6. [mascot-prompts.md](./mascot-prompts.md) — generation prompts for
   Boop in every state, with the consistency workflow.
7. [prototypes/](./prototypes/) — historical HTML builds of the landing
   page, the tenant home, and the run detail (kept for reference;
   the current visual language is in the Figma Make prototype at
   `/Users/michaelruelas/code/michaelruelas/boop-prototype-ui/`).

## Site map

```
booppr.com (public)
├── /                     landing (hero, how it works, sample review,
│                         pricing, FAQ)
├── /pricing              pricing detail (same table, more words)
├── /docs                 links out to the repo docs
├── /signup               entry to the funnel
└── /login                redirect to app.booppr.com

app.booppr.com (tenant, auth: GitHub OAuth + membership)
├── /login
├── /                     → redirect to /t/<slug>/home (last tenant)
├── /t/<slug>/home        KPIs + recent runs
├── /t/<slug>/runs        all runs, cursor-paginated, filters
├── /t/<slug>/runs/<id>   run detail (summary, findings, telemetry,
│                         artifacts, feedback, history)
├── /t/<slug>/prs         tracked PRs + "Review now"
├── /t/<slug>/reports     by-model / by-skill / by-user / by-repo
├── /t/<slug>/billing     plan, usage, invoices
├── /t/<slug>/audit       tenant audit log
└── /t/<slug>/settings/   persona, models, lenses, budget, runner,
                          setup, secrets, repos, members

admin.booppr.com (platform, auth: SSO + platform_admins)
├── /login
├── /tenants              tenant list
├── /tenants/<id>         tenant detail (overview, config, secrets,
│                         repos, members, billing, runs, reports,
│                         audit, danger zone)
├── /metrics              platform KPIs (+ /series, /errors)
├── /audit                platform audit log
├── /billing              per-tenant billing overview
└── /settings/            admins, feature-flags, secret-rotation,
                          persona-preview
```

## The one-paragraph user story

A team lead finds booppr.com, reads a real review Boop left on a PR,
and clicks **Get Boop**. They sign in with GitHub, name their
organization, pick the Solo tier, and install their org's own BoopPr
app on three repos. Five minutes later a teammate opens a PR and gets
a 🐾 status comment, one summary with a findings table, and four
inline comments. The team lead opens `app.booppr.com`, sees the run on
the home page, reads the findings, and bumps the walkthrough model in
settings. At the end of the month the billing page shows 61 reviews
against the 5/day burst cap — well inside the tier. Nobody talked to a
salesperson. Nobody read a manual.
