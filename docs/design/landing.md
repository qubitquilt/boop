# Landing page

> `booppr.com/` — the whole public site for now. One page, one job:
> get a team lead to click **Get Boop**. All copy below is the draft
> to build against. It follows the
> [voice rules](./styleguide.md#2-voice-on-the-web-surface).
>
> **Revision 3** drops the Paper/fawn canvas — the site now ships
> on the same dark + lavender surface as the apps
> ([styleguide §0](./styleguide.md#0-design-direction)). The
> photographic pug mascots and the numbered-section structure
> stay. A working HTML version of the prior Paper iteration lives
> in [`prototypes/landing.html`](./prototypes/landing.html). The
> production implementation is `apps/web-site` (:3003) — section
> components map 1:1 to the sections below.

## Page at a glance

```
┌──────────────────────────────────────────────────────────┐
│ NAV          [pug] BoopPr   How it works  Pricing  Docs  │
│                                    Sign in   [Get Boop]  │
├──────────────────────────────────────────────────────────┤
│ HERO (soft wash, mascot sitting right)                   │
│   eyebrow: AI PR REVIEW                                  │
│   A loyal little pug who                                 │
│   reviews your pull requests.          (accent line)     │
│   subline                    [Get Boop] [sample review]  │
├──────────────────────────────────────────────────────────┤
│ ARTIFACT CAROUSEL                                        │
│   01 Summary   02 Inline     03 Tiers    04 Re-review    │
│   [─── real product UI per tab ───]                      │
├──────────────────────────────────────────────────────────┤
│ 01 HOW IT WORKS       Install · Open a PR · Read         │
│ 02 WHAT YOU GET       tiers table + inline sample        │
│ 03 WHAT BOOP WON'T DO the honesty list                   │
│ 04 PRICING            Solo · Power Solo · Team · Ent.    │
│ 05 FAQ                five questions                     │
├──────────────────────────────────────────────────────────┤
│ FINAL CTA         Get Boop on your next PR. (mascot wag) │
├──────────────────────────────────────────────────────────┤
│ FOOTER                                                   │
└──────────────────────────────────────────────────────────┘
```

## Section 1 — Nav

Fixed top, `bg` paper, 1px `line` bottom border on scroll. 64px tall.

- Left: mascot face (32px) + **BoopPr** wordmark, links to `/`.
- Center-right links (`small`): **How it works**, **Pricing**,
  **Docs** (→ repo docs).
- Right: **Sign in** (ghost) and **Get Boop** (dark pill — the
  Macroscope nav button, `ink` filled, not `accent`; accent is saved
  for in-page CTAs).
- Mobile: links collapse into a menu button. The two buttons stay.

## Section 2 — Hero

Editorial flow: headline left/single-column up to 60ch, mascot
sitting on the right at ≥1024px, wash behind everything.

- **Background:** `bg-sunken` wash (warm cream) with a fine noise
  texture (SVG turbulence, 4% opacity) — Macroscope's airy treatment
  in our palette. No illustration except the mascot.
- **Eyebrow:** `AI PR REVIEW` — micro-label in mono, uppercase,
  tracking wide, `ink-soft`. Qodo's label discipline.
- **Headline:** two-tone lock (Qodo's second-line-in-accent pattern):

  > A loyal little pug who
  > reviews your pull requests.

  line 1 in `ink`, line 2 in `accent`. `display` size.
- **Subline** (unchanged from rev 1): "Boop reads every PR, posts the
  findings as line comments, and sums up what matters in one review.
  Your human reviewers start where Boop leaves off."
- **CTAs:** `Get Boop` (dark pill) + `Read a sample review ↓` (white
  pill, `line` border → §artifact).
- **Mascot:** Boop sitting, 240px, flat line-art per
  [styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug).
  Below 1024px the mascot drops to 96px above the headline; below
  640px it is gone (the wordmark carries it).

## Section 3 — Artifact carousel (the proof)

CodeRabbit's numbered carousel, our content. A bordered card (10
radius, one elevation) that fills the width below the hero:

- **Tabs:** `01 Summary` · `02 Inline` · `03 Tiers` · `04 Re-review` —
  mono uppercase labels, active tab gets the `accent` underline.
- **01 Summary:** a real `## 🐾 Boop's review` summary comment
  (TL;DR + findings table + "What this PR does well"), rendered by
  `<ReviewSummary>` in GitHub chrome.
- **02 Inline:** a rendered inline comment on a diff fragment —
  red/green rows, Boop's plain 2-sentence comment pinned under an
  added line, `BoopPr[bot]` avatar.
- **03 Tiers:** the tier table from §02 below, with the caption
  "Every finding gets a stable ID."
- **04 Re-review:** the `@BoopPr review` trigger comment and the
  👀 → 🎉 reaction sequence, showing re-review costs nothing.

Caption under the card: `An actual Boop review. Nothing staged.`
Tabs auto-advance every 6s and pause on hover/focus; manual tab
clicks stop auto-advance (CodeRabbit's interaction, plus
`prefers-reduced-motion` disables it outright).

## Section 4 — 01 · How it works

Section eyebrow `01 · HOW IT WORKS`, then three numbered cards
across (copy unchanged from rev 1):

> ### 1. Install the app — Your org gets its own BoopPr GitHub App.
> ### 2. Open a PR — Boop posts a 🐾 status comment and starts reading.
> ### 3. Read the findings — one summary, up to eight inline comments.

Plus the re-review footnote line.

## Section 5 — 02 · What a review gets you

Eyebrow `02 · WHAT BOOP SURFACES`. Left, the tier table; right, the
inline-comment sample (copy unchanged from rev 1). The tier dots are
the only color in the section.

## Section 6 — 03 · What Boop will not do

Eyebrow `03 · THE HONEST LIST`. Two-column list, copy unchanged from
rev 1. This stays the conversion lever for senior engineers — above
pricing on purpose.

## Section 7 — 04 · Pricing

Eyebrow `04 · PRICING`. Four cards in bordered grid (copy and ladder
unchanged from rev 1). Team carries the `accent-soft`
`Most teams pick this` badge. Cards are flat — no mascot, per the
usage cap.

## Section 8 — 05 · FAQ

Eyebrow `05 · QUESTIONS`. Five accordion items (copy unchanged from
rev 1).

## Section 9 — Final CTA

Centered `bg-sunken` band: headline **Get Boop on your next PR.**
(dark pill `Get Boop`), with the mascot's wag pose at 96px sitting on
the band's top edge — one flourish, per the usage cap. Footnote:
`Five minutes to install. First review on your next PR. 🐾`

## Section 10 — Footer

Unchanged from rev 1.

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
