# BoopPr — Web design

> The styleguide, the user flows, and the page-by-page UX spec for
> everything a human sees in a browser: the public site, the signup
> funnel, the tenant app, and the super-admin app.

Status: **active, and shipping.** The three surfaces were ticketed as
BOOP-34 through BOOP-44, rebranded onto Tailwind v4 + shadcn/ui under
BOOP-417, and expanded in the 2026 UI/UX redesign to add grouped
navigation, the unified Knowledge Hub, Tickets authoring + lineage,
Goal plan kickoff, consolidated 3-pillar Settings + Event Routing,
operator 360° tenant controls, the `#artifact` landing showcase, and
aligned Receiver 403 / `boop-local` TUI styling. `packages/ui` carries
the tokens and the primitives; `apps/web-site`, `apps/web-tenant`, and
`apps/web-admin` consume them. This directory is the design contract
and the shipped apps are the implementation — where the two disagree,
the apps win and the fix lands here.

**Revision 4 of the styleguide is landing now** under BOOP-417: the
rebrand onto Tailwind CSS v4 + shadcn/ui, with Alabaster Light and
Obsidian Dark as the two themes, Boop Violet `#8B5CF6` and PR Pass
Mint `#10B981` as the identity, Atkinson Hyperlegible Next and Source
Code Pro, and the vector Boop pug in the apps. The token table is
generated from
[`packages/ui/src/tokens.source.ts`](../../packages/ui/src/tokens.source.ts)
— that file is the only place a colour is written by hand.

## The three surfaces

| Surface     | URL (prod)         | App                       | Audience        | Auth                                               |
| ----------- | ------------------ | ------------------------- | --------------- | -------------------------------------------------- |
| Public site | `booppr.com`       | `apps/web-site` (:3003)   | anyone          | none                                               |
| Tenant app  | `app.booppr.com`   | `apps/web-tenant` (:3002) | tenant members  | GitHub OAuth, `boop_session`                       |
| Admin app   | `admin.booppr.com` | `apps/web-admin` (:3001)  | platform admins | GitHub OAuth (org ownership), `boop_admin_session` |

One product, three front doors. The public site sells. The tenant
app is where customers live. The admin app is where we run the
platform. All three share the same two-theme visual language
(see [styleguide.md §0](./styleguide.md#0-design-direction)), and the
public site carries a fourth door into the tenant app.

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
   same rule the narrator follows. The vector pug and lucide icons
   carry the brand chrome, never emoji. Never inside a data table,
   never inside a finding, never as a status glyph.
4. **Data is the interface.** The apps are tables, badges, and forms.
   Boop's users are developers; density beats decoration. Every screen
   answers its question above the fold.
5. **The consoles favor the left edge; the marketing site is centered.**
   The two are different surfaces and the rule is not shared. In the
   apps (admin, tenant) the content pane starts at the gutter — no
   `maxWidth` + `margin: auto`, empty states start at the left, and
   the eye does not jump between the scroll position and the center of
   the window. On booppr.com the page is a centered marketing page:
   `.wrap` is `margin: 0 auto`, the CTA band copy is centered, and
   the paw chip straddles the band's top edge. Exceptions in the apps:
   standalone auth cards (`EmptyState align="center"`) and anything
   that is genuinely a centered figure — a donut with a center label.
6. **Honest states.** Empty states say what to do next. Error states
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
5. [tenant-ux-review.md](./tenant-ux-review.md): the October 2026
   tenant console UX review (evidence, findings), with its entity model
   re-issued 2026-11-16.
6. [admin-app.md](./admin-app.md) — the super-admin app, page by page.
7. [mascot-prompts.md](./mascot-prompts.md) — generation prompts for
   Boop in every state, with the consistency workflow.

The pre-redesign static HTML builds are gone. They were deleted with
the redesign that superseded them; git history before October 2026
still holds them if anyone needs the old cream canvas.

## Site map

```
booppr.com (public, apps/web-site)
└── /                     the whole site, one route
    in-page anchors: #how, #artifact, #next, #cta
    off-site: Sign in / Get Boop → app.booppr.com

app.booppr.com (tenant, auth: GitHub OAuth + membership)
├── /login
├── /                     → redirect to /t/<slug>/home (last tenant)
├── /signup               the funnel entry (+ /signup/done)
├── /t/<slug>/home        getting started, waiting on you, KPIs, goals, recent runs
├── /t/<slug>/goals       goals & plans ledger (+ /t/<slug>/goals/<id> plan kickoff)
├── /t/<slug>/tickets     tickets ledger with New ticket sheet (+ /t/<slug>/tickets/<id> lineage)
├── /t/<slug>/knowledge   4-tab hub: Themes, Repo learnings, Learned rules, Risk areas
├── /t/<slug>/prs         tracked PRs + "Review now"
├── /t/<slug>/runs        all runs, cursor-paginated, filters (+ /t/<slug>/runs/<id>)
├── /t/<slug>/reports     by-model / by-skill / by-user / by-repo (Runs | Cost toggle)
├── /t/<slug>/billing     plan, usage, invoices
├── /t/<slug>/audit       tenant audit log
└── /t/<slug>/settings/   3 pillars: AI & Review (persona, models, skills, providers, secrets),
                          Orchestration & Execution (runner + event routing, setup, repos, budget),
                          Workspace (members)

admin.booppr.com (platform, auth: GitHub org ownership)
├── /login
├── /                     platform overview (KPIs + quick links)
├── /tenants              tenant list
├── /tenants/<id>         tenant 360° (overview, config, flags, secrets,
│                         repos, members, billing, runs, reports,
│                         audit, danger zone; URL-synced ?tab=)
├── /queue                waiting, parked & running jobs
├── /runs                 cross-tenant runs (+ /runs/<id>)
├── /system               fleet health, error budget, stuck runs
├── /metrics              platform KPIs (+ /metrics/series, /metrics/errors)
├── /retrospectives       effectiveness by sampling stratum
├── /audit                platform audit log
├── /billing              per-tenant billing overview + MRR/spend KPIs
└── /settings/            profiles, feature-flags, admins, secret-rotation,
                          persona-preview, brand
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
