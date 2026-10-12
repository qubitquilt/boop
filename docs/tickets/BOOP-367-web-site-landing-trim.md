# BOOP-367: web-site — trim the marketing page to a landing page

## Status

Landed on `brave-toucan` (`2ce67f5`), merged to main via PR #377 (`06dc000`). Exit-criterion verification: not recorded.


## Goal

Cut `booppr.com` from nine sections and 974 lines to five
sections and roughly 350. Every remaining section earns its
place; the rest goes.

## Background

The site was written as a conversion funnel for a
self-serve product. BoopPr is one tenant — the maintainer's —
running in closed beta with an operator-approved signup queue
(BOOP-365). Most of the page now describes a product you
cannot buy:

| Component | Lines | Disposition |
|---|---|---|
| `nav` | 41 | keep |
| `hero` | 36 | keep |
| `sections.tsx` → `HowItWorks` | 32 | keep |
| `sections.tsx` → `WhatYouGet` | ~56 | **cut** — the tier table needs a review on the PR to mean anything |
| `sections.tsx` → `HonestList` | ~28 | keep |
| `artifact-carousel` | 228 | **cut** — the heaviest file on the page |
| `pricing` | 89 | **cut** — see below |
| `faq` | 58 | **cut** |
| `footer` → `CtaBand` + `Footer` | 36 | keep, simplify |

`pricing.tsx` earns its cut on function, not size. Three of
its four tiers link to `/signup?plan=<slug>`, and
`signupUrl()` (`site.ts:5-7`) appends a parameter
`apps/web-tenant/src/app/signup/page.tsx` never reads —
`/signup` ignores search params entirely. Four buttons
advertise a plan choice that is not implemented, on a product
that cannot be purchased. It also holds the only
`mailto:hello@booppr.com` on the site, which is why it cannot
simply vanish: see "What happens next" below.

## Scope

1. **Cut** `artifact-carousel.tsx`, `pricing.tsx`,
   `faq.tsx`, and `WhatYouGet` from `sections.tsx`. Delete the
   orphaned CSS from `app/globals.css` (368 lines today) in
   the same commit — a stylesheet carrying `.price-grid`,
   `.faq-item`, and the carousel's rules is dead weight, and
   per the change-discipline matrix an unused-rule sweep is
   part of this removal, not a follow-up.
2. **Add "What happens next"** — roughly 15 lines replacing
   the pricing section: install the App, we review the
   request, you get an email when it is live. This is the
   loop BOOP-365 opens, and it is what replaces pricing's
   contact surface without pointing anyone at a mailbox.
3. **Keep** `HonestList`. "What Boop will not do" is the
   strongest trust signal on the page and costs 28 lines. If
   one optional section survives the cut, it is this one.
4. **Simplify `footer.tsx`.** `CtaBand` and `Footer` are one
   file exporting two components with near-identical markup;
   the `<Link href="#pricing">` and duplicate-sign-in anchors
   point at removed sections or hardcode `app.booppr.com`
   while `site.ts:9` already exports `loginUrl`.
5. **Fix `site.ts`.** `signupUrl(plan)` loses its parameter
   once no caller passes one; collapse to the single-URL form.
   Leave `APP_URL` and `loginUrl` — `nav` and `hero` use them.

## What happens next — copy sketch

The install button stays. Under BOOP-365 installing *is* the
contact: it creates the tenant and puts it in the queue, so
the page has to say that. Something close to:

> **Install, and we'll take it from there.**
> Installing the GitHub App creates your tenant and sends it
> to us. We review new installs by hand and email you when
> yours is live — usually within a day.

Three lines, no tiers, no prices, no mailbox. Confirm the
timing claim is one the team is willing to stand behind
before it ships; "usually within a day" is a promise, and
BOOP-366 makes the same one on `/signup`.

## Non-goals

- No SEO, analytics, cookie banner, or legal-page work.
  `Footer` currently renders bare text for "Terms · Privacy ·
  Status" with no links; wiring real pages is separate work,
  and this ticket does not invent them.
- No redesign. The visual language stays; the content
  shrinks.
- No change to `/signup` or any funnel route — this is the
  marketing surface only.
- No change to `apps/web-tenant`.

## Acceptance

- `pnpm --filter @boop/web-site typecheck` and `lint` pass.
  This package has **no `test` script** — there is nothing
  else to run, and the PR should say so rather than imply
  coverage it does not have.
- `src/components` holds five files, all reachable from
  `page.tsx`.
- No rule in `globals.css` is unreferenced (spot-check the
  carousel and pricing class names with a grep).
- Every link resolves to a page that exists. The current
  `#pricing` anchors go with the section.
- Site builds and renders with the trimmed content.

## Risk

Low, and reversible — this is a static marketing page with no
auth, no data, and no cross-surface contract. The only
surface crossing is the `/signup` link target, which BOOP-365
and BOOP-366 own.

## Related

- BOOP-365 — the signup behaviour the new section describes.
- BOOP-366 — the same expectation stated on `/signup`. The
  two must agree; they are separate surfaces and separate
  commits.
- BOOP-260 — the pricing ladder the removed section
  described. It stays in `internal/store/pricing.go` and
  `docs/pricing.md`; only the public rendering goes.