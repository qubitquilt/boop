# Landing page

> `booppr.com/` — the whole public site for now. One page, one job:
> get a team lead to click **Get Boop**. All copy below is the draft
> to build against. It follows the
> [voice rules](./styleguide.md#2-voice-on-the-web-surface).
>
> **Revision 4** puts the site on the violet + mint identity, in
> both themes, on the same token layer as the apps
> ([styleguide §0](./styleguide.md#0-design-direction)). The
> photographic pug mascots and the numbered-section structure
> stay; the nav's mark is the vector pug. The implementation is
> `apps/web-site` (:3003) — section components map 1:1 to the sections
> below, and this spec is the draft they were built against.

## Page at a glance

Centered page — `.wrap` is `margin: 0 auto`, so the 1120px column
sits in the middle of the viewport. (The consoles are the opposite;
see [README.md design principle 5](./README.md#design-principles).)

```
┌──────────────────────────────────────────────────────────┐
│ NAV          ▣ BoopPr   How it works  Pricing  Docs     │
│                             Sign in      [Get Boop]     │
├──────────────────────────────────────────────────────────┤
│ HERO (violet radial wash, mascot photo card right)     │
│   eyebrow: AI PR REVIEW                                  │
│   Line-by-line review                                    │
│   on every pull request.               (accent line)     │
│   subline                    [Get Boop] [sample review]  │
├──────────────────────────────────────────────────────────┤
│ THE PROOF — ARTIFACT CAROUSEL   (#artifact)              │
│   01 Summary   02 Inline     03 Tiers    04 Re-review    │
│   [─── real product UI per tab ───]                      │
├──────────────────────────────────────────────────────────┤
│ 01 HOW IT WORKS       Install · Open a PR · Read         │
│ 02 WHAT BOOP SURFACES  tiers table + inline sample       │
│ 03 THE HONEST LIST     what Boop will not do             │
│ 04 BEYOND REVIEW    memory: ledger · summaries · learnings│
│ 05 PRICING            Free · Team · Business · Enterprise  │
│ 06 WHAT HAPPENS NEXT  install · sign in                  │
├──────────────────────────────────────────────────────────┤
│ FINAL CTA         Get Boop on your next PR.  (🐾 chip)   │
├──────────────────────────────────────────────────────────┤
│ FOOTER                                                   │
└──────────────────────────────────────────────────────────┘
```

## Section 1 — Nav

Sticky top, `--boop-bg` fill, 1px `--boop-border` bottom. 64px tall.
Centered on the same 1120px column as the page: `.wrap` is
`margin: 0 auto`, so the wordmark and the link row align with every
other band.

- Left: the vector pug (32px) + **BoopPr** wordmark, links to `/`.
- Center-right links: **How it works** (`#how`), **See a review**
  (`#artifact`), **Pricing** (`#pricing`), **Sign in**
  (→ `app.booppr.com/login`), `<ThemeToggle />`.
- Right: **Get Boop** — the violet gradient pill (`.btn-dark` →
  `--boop-gradient-button`), linking to the signup funnel on
  `app.booppr.com`. One primary action in the nav.
- The `#artifact` section (`ProductShowcase`) pairs a realistic PR review
  summary and inline diff snippet (semantic `--tier-*` tokens) with a
  Workspace & Factory card (Knowledge, Tickets & Goals, Plan & Review).
- The CTA band uses the vector `<BoopMascot variant="head" size={20} />`
  badge — no paw emoji anywhere on the site.
- Below 768px the in-page links (**How it works**, **See a review**,
  **Pricing**) are dropped — every one is reachable from the page
  body. **Sign in** and **Get Boop** stay.

## Section 2 — Hero

Editorial flow: headline left/single-column up to 60ch, mascot
sitting on the right at ≥1024px, wash behind everything.

- **Background:** the page canvas with a wide violet radial
  wash behind the mascot (`--boop-accent-soft` fading out at 60%),
  1px `--boop-border` along the bottom. No illustration except the
  mascot.
- **Eyebrow:** `AI PR REVIEW` — micro-label in mono, uppercase,
  wide tracking, `--boop-fg-muted`.
- **Headline:** two-tone lock (Qodo's second-line-in-accent pattern):

  > Line-by-line review
  > on every pull request.

  line 1 in `--boop-fg-strong`, line 2 in `--boop-accent`. Display
  size: 46px desktop, 34px below 768px. The lock is left-aligned
  within the centered column — a centered hero reads as a splash
  screen.

- **Subline** (unchanged from rev 1): "Boop reads every PR, posts the
  findings as line comments, and sums up what matters in one review.
  Your human reviewers start where Boop leaves off."
- **CTAs:** `Get Boop` (violet gradient pill → the signup funnel) +
  `Read a sample review ↓` (`--muted` pill with a `--input` edge →
  §artifact).
- **Mascot:** the rendered `boop-default` at 300px (its 600px WebP
  derivative, PNG fallback — see [styleguide §1.1](./styleguide.md#11-the-mascot-boop-the-pug)).
  Below 1024px the mascot column drops out entirely and the headline
  runs full width — the wordmark carries the character.

## Section 3 — Artifact carousel (the proof)

A numbered carousel in a bordered card (10px radius, one
elevation) that fills the width below the hero. Section eyebrow
`THE PROOF`, heading "What lands on your PR", lead "Real output,
rendered the way your team reads it."

- **Tabs:** `01 Summary` · `02 Inline` · `03 Tiers` · `04 Re-review` —
  mono uppercase labels with the number in `--boop-accent`, active tab
  gets a 1px `--boop-accent` underline.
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
Tabs auto-advance every 6s and pause on hover; a manual tab click
stops auto-advance for good, and `prefers-reduced-motion: reduce`
disables the timer outright.

## Section 4 — 01 · How it works

Eyebrow `01 · HOW IT WORKS`, heading "Three steps. No manual.", lead
"Install, open a PR, read the findings." Then three numbered cards
across:

> ### 1. Install the app — Your org gets its own BoopPr GitHub App.
>
> ### 2. Open a PR — Boop posts a 🐾 status comment and starts reading.
>
> ### 3. Read the findings — one summary, up to eight inline comments.

Plus the re-review footnote: `Re-review on demand: comment
@BoopPr review on any PR. Boop re-reads only what changed since his
last pass.`

## Section 5 — 02 · What Boop surfaces

Eyebrow `02 · WHAT BOOP SURFACES`, heading "Every finding, labeled",
lead "Three tiers. The author decides what each is worth." Left, the
tier table; right, the inline-comment sample. The tier dots are the
only color in the section.

## Section 6 — 03 · What Boop will not do

Eyebrow `03 · THE HONEST LIST`, heading "What Boop will not do",
lead "Promises that are specific get kept." Two-column list of five
items, each prefixed with a ✕ in `--boop-blocking`. This stays the
conversion lever for senior engineers — above pricing on purpose.

## Section 7 — 04 · Beyond review, 05 · Pricing (#460)

Eyebrow `04 · BEYOND REVIEW`: the code-intelligence memory
story (findings ledger, per-PR summaries, repo learnings)
in three cards. Eyebrow `05 · PRICING`: four cards in a
bordered grid - Free ($0, public repos, BYOK), Team
($100/mo, $50 platform-token allowance), Business
($400/mo, $200), Enterprise (custom). Flat pricing, no
seats; BYOK lifts the allowance cap on paid tiers. Team
carries the `Most teams pick this` badge
(`--boop-accent-soft` wash with a `--boop-accent` border).
Cards are flat - no mascot, per the usage cap. Prices
published after the #467 re-validation (30-day measured
average $0.028/review); see docs/pricing.md.

## Section 8 — 06 · What happens next

Eyebrow `06 · WHAT HAPPENS NEXT`, heading "Install, and get your
workspace ready right away.", lead "Installing the GitHub App creates
your workspace and puts it in the operator queue. Sign in right away
to configure repos, knowledge, and settings while activation
completes." (`<WhatHappensNext />`, `id="next"`, in `sections.tsx`.)

## Section 9 — Final CTA

Centered band on the banner gradient (`--boop-gradient-banner`),
1px `--boop-border` on top. Headline **Get Boop on your next PR.**
with the gradient `Get Boop` pill, and a 🐾 peek chip straddling the
band's top edge — one flourish, per the usage cap. The chip is a
direct child of the band (not of `.wrap`) so its `left: 50%` resolves
against the band rather than the content column. Below 640px it tucks
inline instead, where the absolute offset would collide with the
What happens next section above. Footnote:
`Five minutes to install. First review on your next PR.`

## Section 10 — Footer

Wordmark and a Docs / Pricing / Sign in / GitHub link row on the
left, `© 2026 Qubitquilt · Terms · Privacy · Status` on the right.
1px `--boop-border` on top, `--boop-fg-soft` at 13px.

## Responsive behavior

| Breakpoint | Change                                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| ≥1024px    | hero two-column (60ch + mascot); pricing four-across                                                       |
| 640–1023px | hero stacks, mascot column drops out, h1 drops to 34px; pricing two-across; how-it-works three-across kept |
| <768px     | nav drops the in-page links, keeps Sign in + Get Boop                                                      |
| <640px     | everything single column; tier table becomes stacked rows                                                  |

## States and meta

- **Loading:** none — static page, no client data.
- **Auth:** none. The nav always shows **Get Boop** → the signup
  funnel on `app.booppr.com`. Swapping it for **Open the app** when a
  `boop_session` cookie is present is specced but not built; the site
  does not read auth.
- **SEO:** title `BoopPr — line-by-line review for every pull request`;
  description is the hero subline verbatim (the metadata block in
  `src/app/layout.tsx`). Icons are the 32/192/512 PNG set cut from
  `boop-default`, plus a 180px Apple touch icon on the canvas. The
  Open Graph and Twitter card is `/assets/og-image.png` (1200×630),
  rendered from [`assets/og-image.svg`](./assets/og-image.svg) — edit
  the SVG and re-render rather than editing the PNG.
- **Performance budget:** <100KB fonts (two variable fonts, subset),
  no client JS framework on the landing page beyond the carousel.
  The sample review is server-rendered HTML.
