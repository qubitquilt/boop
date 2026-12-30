# @boop/ui

Shared React primitives and design tokens for the three Next.js
consoles (`@boop/web-admin`, `@boop/web-tenant`, `@boop/web-site`).

## What this package owns

- `src/tokens.source.ts` — **the design tokens, and the only place a
  colour is written by hand.** The contract is
  [docs/design/styleguide.md](../../docs/design/styleguide.md)
  revision 4; this file is the code that follows it.
- `src/tokens.css` — **generated** from the source. Do not edit it.
- `src/` primitives — the shared React components the consoles compose
  from. A component used by one console only does not belong here; it
  lives in that console.
- `src/components/ui/` — the shadcn/ui registry components the
  primitives are built on. Vendored, not a dependency: shadcn is
  source you own. `cn` is the `cn` package from the shadcn org — a
  compiled drop-in for `twMerge(clsx(...))`.
- `src/brand/` — the vector Boop and the brand-kit swatches.

## The two layers

The registry components are stock shadcn, restyled only through the
token layer. The domain primitives are BoopPr's own — the sortable
table with its CSV export, the run, PR status, and runner profile
badges (`ProfileBadge`, `data-testid="profile-badge"`), the stage
timeline, the durable plan board (`PlanBoard`,
`data-testid="plan-board"`, with `plan-board-status`,
`plan-board-in-flight`, `plan-board-group`, `plan-board-row` carrying
`data-boop-touch`, `plan-board-item-state`, `plan-board-item-ticket`,
`plan-board-item-branch`, `plan-board-item-pr`, and
`plan-board-proposed-themes`), the cost table — and they are built on
the registry.

**A domain primitive keeps its name, its props, and its `data-testid`
across a restyle.** The e2e suite asserts on those ids as if they were
API. A visual change is not allowed to move a test id.

## Compatibility note: BOOP-495

`Button` now keeps the caller's `icon` beside the spinner when `loading`
is true. Previously, the spinner replaced that icon. Callers that pass
both props now render both icons, so allow space for the added spinner.

Loading is not disabled (#843): the control keeps its full strength,
announces `aria-busy`, suppresses repeat activations, absorbs the click
(`preventDefault` and `stopPropagation`) so ancestors do not fire, and
swaps `children` for a non-empty `loadingLabel` (`ReactNode`), falling back
to `children` when the label is contentless (undefined, null, booleans,
whitespace-only strings, empty arrays, empty fragments, or DOM elements
whose `children` carry neither text nor an `aria-label`/`alt`/`title`).
Elements that name themselves or render their own content (custom
components) are kept even without a `children` prop. The explicit
`disabled` prop is unaffected.

## The theme layer

Three files, one direction of travel:

```
src/tokens.source.ts  ──(scripts/gen-theme.ts)──▶  src/tokens.css
                                                     src/brand/palette.ts
```

`scripts/gen-theme.ts` writes the generated files.
`scripts/check-theme.ts` is the drift check CI runs, and it also
proves that Tailwind still scans this package.

**Never write a hex in a component.** Read the token. The shadcn
names (`--primary`, `--muted-foreground`, `--success`) are canonical,
and the Tailwind utilities resolve to them (`bg-primary`,
`text-muted-foreground`).

### The one thing that fails silently

Tailwind v4 ignores gitignored paths, and this package reaches each
app through `node_modules`. Without the `@source` directive, a class
used only here emits no CSS and the app renders unstyled — with no
build error. That is why `scripts/check-theme.ts` compiles each app's
stylesheet for real and asserts a probe class from inside this package
reaches the output.

## Consumers

Every `@boop/web-*` app imports both. A change here can break any of
the three surfaces without warning — the cross-surface contract runs
through the tokens and primitives.

## Validation

- Workspace-wide: `pnpm typecheck && pnpm lint` (from the repo root).
- The affected app builds: `pnpm --filter @boop/web-<app> build`.
- The theme: `cd packages/ui && bun scripts/check-theme.ts` and
  `bun test src` (the palette contrast contract).
- Visual regressions land in the CodeceptJS e2e suite
  (`e2e-codecept/styling_test.js`, `responsive_test.js`) — the suite
  exists to catch exactly this package breaking a surface.

## Rules from the repo docs

- A change here is a cross-workspace contract: read
  [docs/agents/change-discipline.md](../../docs/agents/change-discipline.md)
  first (surface table + validation matrix).
- Design decisions settle with the maintainer before the code —
  a token change is user-visible on all three sites.
- A primitive keeps its name, its props, and its `data-testid` across
  a restyle. The e2e suite asserts on those ids as if they were API.
