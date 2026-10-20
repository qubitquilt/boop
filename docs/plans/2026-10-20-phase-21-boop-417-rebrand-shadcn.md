# Phase 21 — the rebrand onto shadcn (BOOP-417)

The epic: [BOOP-417](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/k99y8ms90e01seb28eosn251).
The plan: how the eight slices fit together and why each one is cut
where it is.

## The state this starts from

Three Next.js apps and a shared primitive package, with no CSS
framework at all:

- `packages/ui/src/tokens.css` — 278 lines of custom properties, one
  dark theme, no light counterpart.
- 36 domain primitives in `packages/ui/src/`, every one of them an
  inline `style={{}}` object.
- 918 inline style blocks and 1,787 `var(--boop-*)` reads across
  21,713 LOC.
- 20 distinct `@boop/ui` symbols used by the apps, over 70 call sites
  in 70 files.
- The e2e suite asserts on the token names and the `data-testid`
  values as if they were API.

Shadcn/ui is a Tailwind CSS v4 distribution, not a dependency.
Adopting it means adding Tailwind to three Next.js apps and to a
shared package that those apps consume through `node_modules`.

## The decisions this plan encodes

Four were settled with the maintainer before any code.

1. **The rebrand is the identity, not a restyle.** Violet `#8B5CF6`
   and mint `#10B981`, light and dark themes, Atkinson Hyperlegible
   Next and Source Code Pro, the vector Boop pug in the apps.
2. **The photographic pug stays on the marketing site.** The vector
   replaces `boop-mark.png` in the apps and the nav lockup.
3. **A token bridge with component shims, not a rewrite.** Every
   `@boop/ui` export keeps its name, props, and `data-testid`; only
   its internals change.
4. **The theme is generated from one source.** A hex written by hand
   anywhere else is a bug.

## Why the bridge

A conversion of 21,713 LOC from inline styles to Tailwind classes is
one enormous diff with a regression surface proportional to it. The
bridge splits it:

- The **token layer** carries the identity. Change the tokens, and
  every surface changes with them.
- The **shim layer** carries the mechanics. Each domain primitive is
  reimplemented on the shadcn registry behind its current API, so the
  155 `<Surface>`, 43 `<Button>`, 27 `<Input>`, and 22 `<DataTable>`
  call sites keep working while the visuals move underneath them.
- The **surface ports** then move the layout and the idiom, on their
  own schedule, one surface per PR.

The cost is that two styling idioms coexist during the transition.
That is a real cost, and it is bounded: the shims are deleted in
BOOP-425, and a CI check fails if the `var(--boop-` count rises above
its current value.

## The build order

| Slice | Ticket   | What it lands                                       | Why here                                    |
| ----- | -------- | --------------------------------------------------- | ------------------------------------------- |
| 1     | BOOP-418 | the design contract, this plan                      | the contract settles before the code        |
| 2     | BOOP-419 | Tailwind v4, the token source, the theme, the fonts | everything else reads the token layer       |
| 3     | BOOP-420 | the shadcn registry, the reimplemented primitives   | the whole product changes appearance here   |
| 4     | BOOP-421 | the admin console                                   | the prototype's reference surface           |
| 5     | BOOP-422 | the tenant console                                  | follows the admin console                   |
| 6     | BOOP-423 | the marketing site                                  | the smallest surface; the photo pug stays   |
| 7     | BOOP-424 | the shadcn registry endpoint                        | needs a settled token set to publish        |
| 8     | BOOP-425 | the teardown                                        | last, because the registry reads the tokens |

BOOP-420 is where the product visibly changes. That is deliberate: the
earlier slices are infrastructure that is provably inert, and the one
that moves every pixel is isolated in its own PR with its own review.

BOOP-425 landed as a smaller slice than this plan first described. The
`--boop-*` aliases are a migration path, not a flag day: 74 names are
still read, and the check that guards them fails when the count _rises_
rather than when it is non-zero. The pre-redesign `--boop-color-*` names
are gone — the last read was in the admin's charts, and it now names the
contract directly. The finding tiers keep their names: they carry meaning
the shadcn set has no slot for. The shim wrappers this plan imagined
never existed — the primitives were reimplemented in place, behind their
existing names and props, so there was nothing to unwrap.

## The four corrections the prototype needed

The prototype was the design input. Four things in it did not survive
contact with the measurements, and the plan carries the corrections
rather than the prototype.

### The hex labels and the HSL values were two different colour sets

Twelve of fifteen tokens were off. `--primary: 258 90% 66%` renders
`#895AF6`; the label beside it says `#8B5CF6`. `--accent: 160 84%
39%` renders `#10B77F`; the label says `#10B981`. The inline `<style>`
block and the copyable snippet agreed with each other, so the page
looked consistent — but the swatches in the brand kit, the hex labels,
and the marketing site all pointed somewhere else.

**The plan's answer:** one source, generated. The token file is
emitted from a typed source, the hex labels are read from the tokens
rather than typed next to them, and the registry item is emitted from
the same place. OKLCH, because the shadcn registry schema wants
complete colour values and the bare HSL channels of the in-app
convention do not stand alone in a consumer's `globals.css`.

### Mint was overloaded onto `--accent`

In stock shadcn, `--accent` is the quiet panel colour. The prototype
repointed it at mint, which turns every dropdown selection, every
selected combobox row, and every switched-on toggle into a mint block.

**The plan's answer:** `--accent` keeps its shadcn meaning. Mint is
`--success` / `--success-foreground`.

### Four contrast failures

| element                   | measured        | needed | answer                                                          |
| ------------------------- | --------------- | ------ | --------------------------------------------------------------- |
| mint as text on white     | 2.54:1          | 4.5:1  | `--success-foreground` is `#047857` in light, `#34D399` in dark |
| `#8B5CF6` as link text    | 4.23:1          | 4.5:1  | `--link` is `#6D28D9` light, `#A78BFA` dark                     |
| white on `#8B5CF6` button | 4.23:1          | 4.5:1  | `--primary` is `#7C3AED`; `#8B5CF6` stays the brand colour      |
| input border              | 1.48:1 / 1.38:1 | 3:1    | `--input` is `#8F7AC4` light, `#6A5CA8` dark                    |

One hue, three roles: `--primary` is the fill, `--brand` `#8B5CF6` is
the identity, `--link` is the text.

The input border was already failing before the rebrand —
`--boop-border-strong` measured 1.44:1 — so this is a pre-existing gap
the rebrand fixes rather than one it introduces.

### Atkinson Hyperlegible ships two weights

400 and 700, no variable axis. The apps declare 75 weights outside
that range, so every one of them would be browser-synthesized.

**The plan's answer:** Atkinson Hyperlegible Next, the same family
with a real 200–800 weight axis. Verified present in
`next/font/google` 16.4.2's own font list.

## The two things that are easy to get wrong

### Tailwind does not scan `packages/ui`

Tailwind v4 ignores gitignored paths, and `@boop/ui` reaches each app
through `node_modules`. Without an explicit `@source`, every class
used only inside the shared package emits no CSS and the app renders
unstyled — silently, with no build error.

The directive is `@source "../../../../packages/ui/src"` from
`apps/web-admin/src/app/globals.css`. Four levels up. A build
assertion proves a class used only inside the package reaches the
output, so this cannot regress unnoticed.

### Shadcn's `Sidebar` does not know about the Boop contract

`data-boop-shell`, `data-boop-rail-hide`, and the 234px/60px column
widths are asserted by the responsive e2e suite. The shadcn `Sidebar`
has none of them. They are re-emitted in BOOP-420, and
`responsive_test.js` is the canary that says so.

## What is not in this epic

- **`recharts`.** The shadcn chart block would pull it to replace SVG
  that already works. The charts stay hand-rolled.
- **A light theme for the marketing hero.** The photographic pug is a
  baked JPEG on a cream matte; it reads as a photo card on both
  canvases, so the site themes around it rather than restyling it.
- **Any Go, runner, or OpenAPI change.** The receiver and the runner
  are untouched by all eight slices.
