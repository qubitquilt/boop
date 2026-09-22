# Landing page

> `booppr.com/` — the whole public site for now. One page, nine
> sections, one job: get a team lead to click **Get Boop**. All copy
> below is the draft to build against. It follows the
> [voice rules](./styleguide.md#2-voice-on-the-web-surface).

## Page at a glance

```
┌──────────────────────────────────────────────────────────┐
│ NAV          🐾 BoopPr      How it works  Pricing  Docs  │
│                                     Sign in   [Get Boop] │
├──────────────────────────────────────────────────────────┤
│ HERO                                                     │
│   A loyal little pug who reviews your pull requests.     │
│   subline                                    [Get Boop]  │
│   [─── real Boop review summary, rendered ───]           │
├──────────────────────────────────────────────────────────┤
│ HOW IT WORKS        1 Install   2 Open a PR   3 Read     │
├──────────────────────────────────────────────────────────┤
│ WHAT A REVIEW GETS YOU     tiers table + inline sample   │
├──────────────────────────────────────────────────────────┤
│ WHAT BOOP WILL NOT DO      the honesty list              │
├──────────────────────────────────────────────────────────┤
│ PRICING                  Solo · Power Solo · Team · Ent. │
├──────────────────────────────────────────────────────────┤
│ FAQ                      five questions                  │
├──────────────────────────────────────────────────────────┤
│ FINAL CTA                Get Boop. He is a good boy.     │
├──────────────────────────────────────────────────────────┤
│ FOOTER                                                   │
└──────────────────────────────────────────────────────────┘
```

## Section 1 — Nav

Fixed top, `bg` paper, 1px `line` bottom border on scroll. 64px tall.

- Left: `🐾 BoopPr` wordmark (h3 weight, links to `/`).
- Center-right links (`small`): **How it works** (anchor), **Pricing**
  (anchor), **Docs** (→ repo docs).
- Right: **Sign in** (ghost button → `app.booppr.com/login`) and
  **Get Boop** (primary button → `/signup`).
- Mobile: links collapse into a menu button. The two buttons stay.

## Section 2 — Hero

Two-column at ≥1024px (copy left, artifact right), stacked below.

**Copy:**

> # A loyal little pug who reviews your pull requests.
>
> Boop reads every PR, posts the findings as line comments, and sums
> up what matters in one review. Your human reviewers start where
> Boop leaves off.
>
> **[ Get Boop ]** 　[ Read a sample review ↓ ]

- H1 is the tagline, `display` size, 60ch measure. No period change,
  this is the brand line.
- Subline: two sentences, both under 20 words (voice rule).
- Primary CTA → `/signup`. Secondary is an anchor jump to §4.

**Artifact:** a real Boop summary comment rendered by
`<ReviewSummary>` inside a GitHub-chrome frame (file header bar,
avatar `BoopPr[bot]`, reaction row). Use a real run from the
`qubitquilt/boop` repo — pick one with 1 Blocking + 1 Follow-up + 1
Optional so the tiers show. The artifact is captioned:

> <sub>An actual Boop review. Nothing staged.</sub>

No other decoration. No gradient, no illustration, no screenshot of
a dashboard.

## Section 3 — How it works

Three cards across, numbered, one action each:

> ### 1. Install the app
> Your org gets its own BoopPr GitHub App. Pick the repos. Two
> minutes.
>
> ### 2. Open a PR
> Boop posts a 🐾 status comment and starts reading. A review lands
> in one to three minutes.
>
> ### 3. Read the findings
> One summary with a findings table. Up to eight inline comments
> pinned to the diff. Fix, discuss, or ignore with a reason.

Below the cards, one line of `small` text:

> Re-review on demand: comment `@BoopPr review` on any PR. Boop
> re-reads only what changed since his last pass.

## Section 4 — What a review gets you

Left: the tier table. Right: one inline-comment sample, rendered in
GitHub diff chrome (red/green rows, Boop's comment pinned under an
added line).

> ### Every finding, labeled
>
> | Tier | What it means | Your move |
> |---|---|---|
> | 🔴 Blocking | A real bug, a silent failure, a missing test for a real failure mode. | Fix before merge. |
> | 🟡 Follow-up | Worth addressing soon. | Merge is fine; file a ticket. |
> | 🟢 Optional | Naming, cleanup, small improvements. | Take it or leave it. |
>
> Every finding gets a stable ID — `B1`, `F1`, `O1`. Write
> `fix B1` in a commit message and trace it back.

Caption under the inline sample:

> <sub>Inline comments stay plain. No emoji, no formula, one idea per
> sentence.</sub>

## Section 5 — What Boop will not do

The honesty section. Two-column list, `h2` reads:

> ## What Boop will not do

> - **Write the fix.** Findings carry a suggested approach. The patch
>   is yours — you have context Boop does not.
> - **Comment on every line.** Eight findings per review, max. Noise
>   erodes trust.
> - **Approve or block the PR.** Boop posts a review. Humans decide.
> - **Run your tests or check CI.** Boop reads the diff. Merge
>   readiness is a code-review signal, nothing more.
> - **Overclaim.** "Probably re-introduces the same bug shape" — never
>   "definitely will break."

This section is the conversion lever for senior engineers. It goes
above pricing on purpose.

## Section 6 — Pricing

Four cards, prices from [docs/pricing.md](../pricing.md). Footnote
under the grid, `small` + `ink-faint`:

> <sub>Draft pricing. The daily cap is a burst ceiling, not an
> allowance — most teams review far under it.</sub>

| | **Solo** | **Power Solo** | **Team** | **Enterprise** |
|---|---|---|---|---|
| Price | **$15/mo** | **$100/mo** | **$400/mo** | custom |
| Reviews / day | 5 | 50 | 200 | custom |
| Storage per repo | 1 GB | 30 GB | 100 GB shared | custom |
| Review priority | standard | faster | faster | fastest |
| Multi-user dashboard | — | — | ✓ | ✓ |
| | [Start solo] | [Start shipping] | [Start as a team] | [Talk to us] |

- **Team** carries a `Most teams pick this` badge in `accent-soft`.
- Every card CTA goes to `/signup?plan=<tier>`; Enterprise opens a
  mailto until a contact form exists.
- `/pricing` (the detail page) is out of scope for launch; the nav
  anchor scrolls here.

## Section 7 — FAQ

Five items, accordion, closed by default:

1. **Does Boop write code?** No. Boop reviews. You keep the pen.
2. **What does Boop do with my code?** Each PR is cloned into a
   one-shot runner, reviewed, and discarded per your plan's storage
   policy. Code never trains a model.
3. **Which languages?** Any language a human can review. The expert
   catalog covers 28 lenses, from code quality to security.
4. **Can I tune the reviews?** Yes. Persona, per-stage models, lenses,
   and budgets are all per-tenant settings.
5. **How do I cancel?** One button in billing. Your GitHub App is
   removed, your data is deleted on schedule.

## Section 8 — Final CTA

Centered, `bg-sunken` band:

> ## Get Boop on your next PR.
>
> [ Get Boop ]
>
> <sub>Five minutes to install. First review on your next PR. 🐾</sub>

## Section 9 — Footer

Two lines, `small`, `ink-soft`:

- Line 1: **BoopPr** · Docs · Pricing · Sign in · GitHub (repo link)
- Line 2: `© 2026 Qubitquilt` · Terms · Privacy · Status
  (Terms/Privacy are stub pages until legal drafts them; Status links
  to the status page when it exists.)

## Responsive behavior

| Breakpoint | Change |
|---|---|
| ≥1024px | hero two-column; pricing four-across |
| 640–1023px | hero stacks (artifact under CTA); pricing two-across; how-it-works three-across kept |
| <640px | everything single column; tier table becomes stacked rows; nav links in menu |

## States and meta

- **Loading:** none — static page, no client data.
- **Signup CTA when signed in:** the nav swaps **Get Boop** for
  **Open the app** (→ `app.booppr.com`). Detection via the
  `boop_session` cookie, server-rendered, no flicker.
- **SEO:** title `BoopPr — a loyal little pug who reviews your pull
  requests`; description ≤155 chars from the hero subline; OG image is
  the sample-review card, generated static.
- **Performance budget:** <100KB fonts (two variable fonts, subset),
  no client JS framework on the landing page beyond the accordion and
  the menu. The sample review is server-rendered HTML.
