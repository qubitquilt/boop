# Plan: BOOP-35 — ui: shared primitives

Date: 2026-09-21 · Status: draft · Phase 10 · Ticket:
[BOOP-35](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/w7wnqr78gxss0muudcv3wrwl)
(stack slot 30; depends on BOOP-34). Companion plan:
[BOOP-34](./2026-09-21-phase-10-boop-34-web-scaffold.md).

## Goal (ticket, restated)

Build the real shared component library at
`packages/ui`: eight primitives that every screen from
BOOP-38 on consumes, so the screens stay thin. Exit
criterion: each primitive renders a default story in
Storybook at `http://localhost:6006`, and `<ConfigForm>`,
`<SecretInput>`, `<FeedbackForm>`, `<RoleGate>` have at
least one story each showing the error / disabled /
forbidden states.

## Current state (after BOOP-34)

- `packages/ui` is a workspace package with eight stub
  components and a barrel export.
- `packages/api-client` is in the workspace; its generated
  types (`components["schemas"]`) are importable. Spec
  shapes this plan leans on (verified against
  `apps/api/openapi.yaml`):
  - `KpiBlock` (admin KPIs: active_tenants, runs_today,
    success_rate, cost_today, mrr, error_budget_pct) and
    `TenantKpi` (tenant KPIs: reviews_today,
    daily_review_limit, success_rate, cost_this_month,
    monthly_budget_usd, active_members).
  - `RunStatus` enum: `pending | running | succeeded |
    failed` (no `canceled` — see OQ-1).
  - `FeedbackRequest`: rating 1..5, category enum `wrong |
    noisy | missed | outdated | other`, optional comment,
    optional `finding_pks: int[]`. POST path:
    `/api/tenants/{id}/runs/{runID}/feedback` (BOOP-31).
  - `TenantConfig` / `FieldDocument` /
    `TenantConfigField` enum (persona, models,
    default_skill_set, budget, runner_image,
    runner_resources, setup_manifest, retention,
    allowed_repos, custom_skills) for ConfigForm.
  - Cost data arrives via the report schemas
    (`ReportByModel` / `ReportBySkill` / `ReportByUser` /
    `ReportByRepo`) and `BillingRow` for admin billing.
- `apps/runner` pins zod 4.6.5; `packages/ui` must stay on
  the same major (BOOP-64's dedupe lesson).

## Decisions

D1 — Storybook in `packages/ui`, framework
`@storybook/react-vite` (a component library does not need
the Next framework layer; Vite boots faster). Port 6006 per
the exit criterion. Stories colocated:
`src/<primitive>/<primitive>.stories.tsx`. Addons:
`@storybook/addon-essentials`; add `@storybook/addon-a11y`
only if it does not fight the pinned version. Pin the
current stable Storybook major at implementation time and
lock it in `packages/ui/package.json`.

D2 — Runtime deps: `react`/`react-dom` (peer) + `zod`
only. No chart library, no util library: the sparkline is a
hand-rolled inline SVG polyline; the CSV export is a
hand-rolled Blob download. Type-only imports from
`@boop/api-client` keep the runtime dep-free.

D3 — Types come from the generated spec shapes, with
screen-level mappers. `KpiBlock` (admin) and `TenantKpi`
(tenant) have different fields, so `KpiCard` takes plain
card props and the screen maps the block onto it; a story
proves the mapping against the generated types. Same
pattern for `CostTable` (see 278c).

D4 — zod ^4.6 for `ConfigForm` schemas and
`FeedbackForm` validation (same major as the runner, D2 of
BOOP-64's rationale).

D5 — Server/client split. `RoleGate` is a server
component (no `"use client"`; it must never ship a client
bundle). Interactive primitives — `ConfigForm`,
`SecretInput`, `TimeRangePicker`, `CostTable`,
`FeedbackForm` — are client components. `KpiCard` and
`RunStatusBadge` render on both.

D6 — Styling: plain CSS, no framework (BOOP-34 D6). One
`src/tokens.css` with CSS custom properties (status colors,
spacing, type scale) plus per-primitive CSS imports from
the component file. Tailwind stays an open question until a
screen (BOOP-39+) actually demands it.

D7 — No real HTTP in the component. Each primitive takes a
callback (`onSave`, `onSubmit`, `onReplace`) and the
screens wire `@boop/api-client` behind it. Stories use
in-memory handlers. This keeps the library honest and the
BOOP-39+ wiring one-liner thin.

## Primitive specs

### 278a — `<KpiCard>`

Props:

```
{
  label: string;
  value: string | number;
  delta?: { pct: number; direction: "up" | "down" | "flat";
            caption?: string };
  series?: number[];          // sparkline, oldest → newest
  accent?: "default" | "good" | "warn" | "bad";
}
```

Sparkline: 64×24 SVG polyline, `preserveAspectRatio="none"`
so any series length fits. Story "from KpiBlock" imports
`components["schemas"]["KpiBlock"]` and maps two fields
(e.g. `runs_today` with a delta and `cost_today`) through
the card to prove the type alignment (D3). A second story
maps `TenantKpi.reviews_today` against
`daily_review_limit` as the caption.

### 278b — `<RunStatusBadge>`

Props: `{ status: RunStatus | "canceled" }`. Five states
with fixed color + glyph pairs defined once in
`tokens.css`: pending (grey, hourglass), running (blue,
pulse dot), succeeded (green, check), failed (red, cross),
canceled (amber, dash). Story shows all five in one
canvas. See OQ-1 for the spec enum gap.

### 278c — `<CostTable>`

The ticket's columns (count, tokens, prompt cost,
completion cost, total cost) are the runner-telemetry
granularity; the spec's report buckets carry `runs` +
`cost_usd`, and `BillingRow` carries spend/limits. So the
primitive owns a neutral row type and the screens map:

```
type CostRow = {
  label: string;             // model / skill / user / repo / tenant
  count: number;
  tokens?: number;
  promptCost?: number;
  completionCost?: number;
  totalCost: number;
};
```

Features: client-side sort per column (asc/desc toggle),
pagination (page size 20, prev/next), CSV export button
(Blob + `a[download]`, hand-rolled per D2). Ship
convenience mappers `fromReportByModel(...)` (and friends)
next to the component for the four report schemas; the
admin `BillingRow` map lands with BOOP-44 when that screen
exists. Stories: default table from `ReportByModel`-shaped
data, sorted state, empty state.

### 278d — `<ConfigForm>`

Generic over a zod schema:

```
{
  schema: z.ZodType<T>;
  value: T;
  onSave(doc: T, reason?: string): Promise<void>;
  reasonRequired?: boolean;   // admin override path (spec:
                              //   AdminOverrideRequest)
  preview?: ReactNode;
  disabled?: boolean;
}
```

Control rendering: string → textarea, enum → select,
number → input, boolean → checkbox. Field-level errors
merge local zod issues with server errors
(`BoopApiError.param` = `{field, message}` from the
receiver's 400/422 bodies). `PATCH
/api/tenants/{id}/config/{field}` happens in the screen
(BOOP-39/BOOP-40); the form only calls `onSave` (D7). Optional
preview pane renders beside the form (used later for the
persona JSON preview). Stories: default, validation error
(zod + server-shaped error both shown), disabled,
reason-required.

### 278e — `<SecretInput>`

Write-only password input. Props:

```
{
  fingerprint?: string;   // caller-supplied, e.g. last 4
  rotatedAt?: string;     // rotation stamp, ISO
  onReplace?(value: string): Promise<void>;
  disabled?: boolean;
}
```

Never echoes a stored secret; typing a new value enables
"replace"; blur clears the field. Stories: default (with
fingerprint + stamp), replace flow, disabled.

### 278f — `<TimeRangePicker>`

Props: `{ value: { from: string; to: string };
onChange(range): void; presets?: ... }` — presets today /
7d / 30d / 90d / custom (ticket contract), custom mode
reveals two `datetime-local` inputs. Emits ISO strings.
Story: preset switching + custom range.

### 278g — `<RoleGate>`

Server component. Props:
`{ role: "admin" | "member"; children: ReactNode }`.
Semantics: admin ⊇ member (an admin claim satisfies a
member gate). The verified claims come from the app's
session layer — BOOP-36/BOOP-37's middleware — via an accessor
the app provides (`packages/ui` exports the component and
the contract; the accessor wiring lands with those
tickets). Returns `null` when the claim's role is
insufficient — no forbidden UI in the app by design; the
forbidden rendering exists only as a story (mock accessor)
to satisfy the exit criterion. Story: allowed +
forbidden.

### 278h — `<FeedbackForm>`

Props:

```
{
  findings?: { pk: number; path: string; line?: number;
               title: string }[];   // multi-select source
  onSubmit(payload: FeedbackRequest): Promise<void>;
  disabled?: boolean;
}
```

Category select from the spec enum (`wrong, noisy, missed,
outdated, other`), rating 1–5 (the five CHECK-constrained
values), optional comment, optional finding_pks
multi-select. zod-validated client-side (D4); the POST to
`/api/tenants/{id}/runs/{runID}/feedback` is wired in the
run-detail screen (BOOP-38). Stories: default, error
(missing rating), disabled, submitted.

## Storybook setup

Files: `packages/ui/.storybook/main.ts` (framework
react-vite, stories glob `src/**/*.stories.tsx`, essentials
addons), `packages/ui/.storybook/preview.ts` (imports
`tokens.css`, centers the canvas), scripts in
`packages/ui/package.json`: `storybook` (dev -p 6006) and
`build-storybook`. Root turbo `dev` task must NOT swallow
it (it is a package-local script, not in the turbo
pipeline — document that in the storybook section of
development.md).

## Build order

1. Storybook workspace boots with one story (278 pre-step)
2. Render-only primitives: 278b RunStatusBadge, 278a
   KpiCard, 278f TimeRangePicker
3. Interactive primitives: 278c CostTable, 278e
   SecretInput, 278d ConfigForm, 278h FeedbackForm
4. Server-side: 278g RoleGate
5. Tokens + barrel polish, full verify

Verify:

```
pnpm --filter @boop/ui storybook   # :6006, all 8 default stories
pnpm typecheck && pnpm lint && pnpm test
# grep the stories for the four required-state canvases:
rg -l "forbidden|error|disabled" packages/ui/src --glob "*.stories.tsx"
```

## Exit criterion mapping

- Each primitive renders a default story on :6006 →
  Storybook canvases for all eight.
- ConfigForm / SecretInput / FeedbackForm / RoleGate
  error/disabled/forbidden stories → the four named
  stories above.
- No new runtime deps beyond react/zod → package.json
  diff is the proof.

## Doc & CI touchpoints

- `docs/development.md`: Storybook paragraph under the new
  web section (boot command, port, where stories live).
- `docs/tickets/README.md`: move BOOP-35 to landed in the
  landing commit; Phase 10 closes with it.
- CI: nothing required; the optional `build-web.yaml`
  from BOOP-34 can absorb a Storybook build check if
  wanted.

## Risks / open questions

- OQ-1: `RunStatus` in the spec lacks `canceled`, but the
  ticket names it. Badge supports it permissively; if the
  receiver can actually emit a canceled run (BOOP-21's
  rate-limited ack is a different state), add it to the
  spec enum in a one-line spec edit + api-gen run, not in
  this ticket.
- OQ-2: Storybook major at implementation time — pin
  whatever is current; the contract is the exit criterion,
  not the version.
- OQ-3: design tokens: `tokens.css` is a starter set; the
  real visual pass arrives with the screens (BOOP-39–BOOP-44).
  Do not gold-plate here.
- OQ-4: RoleGate's claims accessor is deliberately
  unwired until BOOP-36/BOOP-37 define the session layer in
  the web apps.

## Effort

Two to three working days: Storybook setup 0.5d,
render-only primitives 0.5d, interactive primitives 1–1.5d,
RoleGate + tokens + stories polish 0.5–1d.
