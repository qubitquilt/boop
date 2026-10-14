# Plan: BOOP-34 — web: Next.js monorepo scaffold

Date: 2026-09-21 · Status: draft · Phase 10 · Ticket:
[BOOP-34](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/lkrbyqfin8pryqobbz8cgkok)
(stack slot 29; depends on BOOP-33, landed). Companion
plan: [BOOP-35](./2026-09-21-phase-10-boop-35-ui-primitives.md).

## Goal (ticket, restated)

pnpm workspaces + Turborepo at the repo root. Two Next.js 14
App Router apps — `apps/web-admin` (:3001) and
`apps/web-tenant` (:3002) — with route shells only, no
business logic. `packages/ui` stubs and `packages/api-client`
in the same workspace. Exit criterion: `pnpm install`
succeeds, `pnpm dev` serves both apps on separate ports,
`pnpm build` produces deployable bundles, the shared
packages export stubs and types.

## Current state (what exists before this ticket)

- `packages/api-client` already exists from BOOP-33:
  `@boop/api-client` with the `BoopApiClient` fetcher and
  generated `src/types.gen.ts` (from
  `apps/api/openapi.yaml` — every shape the UIs need, from
  `KpiBlock` to `BillingRow`). Drift-gated by
  `.github/workflows/api-drift.yaml` via its Makefile's
  `api-drift` target. It is a standalone bun package with its
  own `bun.lock`.
- `apps/runner` is bun-native with its own CI
  (`build-runner.yaml` runs `bun install --frozen-lockfile`
  inside the package dir). Not part of this ticket.
- No root `package.json`; `.gitignore` scopes
  `node_modules/` per package.
- `apps/api/openapi.yaml` is the contract the two UIs will
  consume; BOOP-36 (admin) and BOOP-37 (tenant) wire the
  real fetchers and auth.

## Decisions

D1 — Workspace membership. `pnpm-workspace.yaml` covers
exactly the ticket's four packages: `apps/web-admin`,
`apps/web-tenant`, `packages/ui`, `packages/api-client`.
`apps/runner` stays outside: bun-native, own CI and
lockfile, no stake in this ticket. Pulling the runner into
turbo later is a one-line `pnpm-workspace.yaml` edit; note
it in the follow-up only if wanted.

D2 — Lockfiles. Root `pnpm-lock.yaml` for the four workspace
packages. `apps/runner/bun.lock` stays (CI frozen-lockfile
depends on it). `packages/api-client/bun.lock` is removed
once pnpm manages it — the Makefile's `bun x` commands do
not read a lockfile, and the api-drift CI workflow is
unaffected.

D3 — Versions, pinned at implementation time:

- Next.js 14 (App Router) per the ticket contract; pin the
  latest 14.x patch and React 18.3.x. If the team prefers
  the current Next major at scaffold time, bump in this PR —
  the contract is the App Router route shape, not the
  version number. Do not bump silently in a later ticket.
- TypeScript ^5.9 (matches `packages/api-client`). The
  runner's `typescript ^7` is runner-local; the web stack
  stays on 5.9 for Next 14 compatibility.
- Node >= 22 (matches the runner's engines and CI
  setup-node). pnpm pinned via the root `packageManager`
  field.
- Turborepo v2 (`turbo.json` v2 `tasks` schema).
- ESLint 8 + `eslint-config-next` (the create-next-app@14
  pairing: per-app `.eslintrc.json` with
  `next/core-web-vitals`); `typescript-eslint` for
  `packages/*`. One ESLint major across the workspace; the
  ESLint 9 flat-config migration rides the Next major bump
  whenever that happens.
- Prettier at root: defaults plus `doubleQuote: true`
  (matches the existing TS style in
  `packages/api-client/src/client.ts`). Applies to the new
  packages only; no reformat of existing code in this
  ticket.

D4 — Ports. web-admin 3001, web-tenant 3002 (exit
criterion). Set in each app's dev script: `next dev -p
3001`.

D5 — Deployable bundles. `output: "standalone"` in each
app's `next.config.mjs`; `pnpm build` then yields a bundle
runnable as `node .next/standalone/server.js`. Dockerfiles
and k8s wiring for the web apps are NOT in this ticket —
they land with the deployment wave that follows BOOP-45.
Record as a follow-up so it is not lost.

D6 — No CSS framework in this ticket. Route shells get
plain JSX + minimal inline styles. The Tailwind-or-not
decision is deferred to BOOP-35, which styles the
primitives for real (see that plan's D6).

D7 — `packages/ui` stubs (277d). Eight barrel-exported
stubs matching BOOP-35's file list: `KpiCard`,
`RunStatusBadge`, `CostTable`, `ConfigForm`, `SecretInput`,
`TimeRangePicker`, `RoleGate`, `FeedbackForm`. Each
compiles, renders a labelled placeholder, and carries typed
placeholder props. Storybook itself lands in BOOP-35 (its
exit criterion owns port 6006).

D8 — `packages/api-client` wiring (277e). No file moves, no
fetcher changes (the real wiring is BOOP-36). The package
joins the workspace; both apps prove the link with a
type-only import of a spec type (admin:
`AdminTenantListResponse`; tenant: `TenantSummary`) in a
placeholder page, so the wiring compiles without any
runtime call.

D9 — `middleware.ts` placeholders. Both apps get a
pass-through `src/middleware.ts` with a comment naming the
ticket that fills it: BOOP-36 (admin platform-admin cookie
gate), BOOP-37 (tenant session gate). No auth logic now.

D10 — Build order differs from ticket order. The ticket
lists 277a→e, but `packages/api-client` must be in the
workspace before the apps can import its types, so the
dependency-aware order is: 277a (root) → 277e (api-client
joins) → 277d (ui stubs) → 277b (web-admin) → 277c
(web-tenant) → verify. Each sub-ticket is still one
fixup-style commit before export, per the tickets README
conventions.

## Work plan

### 277a — root workspace

Files: `package.json`, `pnpm-workspace.yaml`, `turbo.json`,
`tsconfig.base.json`, root `.prettierrc.json` +
`.prettierignore`, root `eslint.config.mjs` (typescript-eslint
for `packages/*`; the apps lint through their own
`.eslintrc.json`), `.gitignore` additions.

Key contents:

- `package.json`: private; `packageManager: "pnpm@<current>"`;
  `engines.node >= 22`; scripts `dev`, `build`, `lint`,
  `typecheck`, `test` all delegating to `turbo run <task>`;
  devDependencies `turbo`, `prettier`, `eslint`,
  `typescript-eslint`.
- `pnpm-workspace.yaml`: the four packages from D1.
- `turbo.json` (v2): `dev` persistent, cache false; `build`
  with `dependsOn: ["^build"]` and outputs
  `[".next/**", "!.next/cache/**"]`; `lint`, `typecheck`,
  `test` cacheable.
- `tsconfig.base.json`: `strict`,
  `moduleResolution: "bundler"`, target ES2022, base paths
  for `@boop/*`; per-package tsconfigs extend it. Project
  references per the ticket: `packages/ui` and
  `packages/api-client` are composite; each app's
  `tsconfig.json` lists both under `references`, and the
  root `typecheck` task runs `tsc --noEmit -b` so the
  graph typechecks in one shot. Next still builds with
  SWC (references are for typecheck + editor navigation,
  not bundling).
- `.gitignore`: add root-wide `node_modules/`, `.next/`,
  `.turbo/`, `dist/`; keep the runner entries as-is.

### 277e (first) — packages/api-client joins

Files: no moves; delete `packages/api-client/bun.lock`
(D2). The Makefile, scripts, and drift gate are untouched.

### 277d — packages/ui stubs

Files: `packages/ui/package.json` (`@boop/ui`; peerDeps
react/react-dom; exports map `.` → `src/index.ts`),
`packages/ui/tsconfig.json`, `packages/ui/src/index.ts`
barrel, and eight dirs `src/<primitive>/index.tsx` — kpi-card,
run-status-badge, cost-table, config-form, secret-input,
time-range-picker, role-gate, feedback-form.

Each stub: a named export matching the primitive name,
minimal typed props, and a labelled placeholder box
("KpiCard stub — implemented in BOOP-35"). No styles, no
Storybook, no logic.

### 277b — apps/web-admin

Files: `apps/web-admin/package.json` (`@boop/web-admin`;
`next`, `react`, `react-dom`; dev script `next dev -p
3001`), `next.config.mjs` (standalone, D5), `tsconfig.json`
(extends base + Next plugin), `.eslintrc.json`
(next/core-web-vitals), `src/app/layout.tsx`,
`src/app/page.tsx`, and route dirs — `login/`, `tenants/`,
`tenants/[id]/`, `metrics/`, `audit/`, `billing/`,
`settings/` — each with a placeholder `page.tsx` (server
component, heading only). Plus `src/middleware.ts`
placeholder (D9) and one type-only import from
`@boop/api-client` in the tenants placeholder (D8).

Layout shell: html/body, app name, a nav placeholder list
(the real nav arrives with BOOP-36's SSO shell).

### 277c — apps/web-tenant

Same shape, `@boop/web-tenant`, dev `next dev -p 3002`.
Routes: `login/`, `t/[slug]/home/`, `t/[slug]/runs/`,
`t/[slug]/runs/[id]/`, `t/[slug]/prs/`,
`t/[slug]/reports/`, `t/[slug]/billing/`, and a
`t/[slug]/settings/` segment with `layout.tsx` + index
`page.tsx`. The concrete settings leaves (persona, models,
budget, runner, repos, members, audit, ...) arrive with
BOOP-39–BOOP-41; the scaffold sets the segment only. Type-only
import from `@boop/api-client` in the runs placeholder.

## Build order & commands

1. Root scaffolding (277a) → `pnpm install`
2. api-client joins the workspace (277e-lite): delete its
   bun.lock, re-run `pnpm install`
3. ui stubs (277d)
4. web-admin (277b), then web-tenant (277c)
5. Full verify (below), then docs updates

Verify:

```
pnpm install
pnpm dev          # turbo persistent: both apps up
curl -s localhost:3001/tenants | head    # placeholder HTML
curl -s localhost:3002/t/x/home | head   # placeholder HTML
pnpm build
pnpm typecheck && pnpm lint && pnpm test
make -C packages/api-client api-drift    # unchanged gate
```

## Exit criterion mapping

- `pnpm install` succeeds → step 1–2 above.
- `pnpm dev` starts both apps on 3001/3002 → turbo `dev`
  task runs both apps' persistent dev scripts (D4).
- `pnpm build` produces deployable bundles → standalone
  output in both apps (D5); smoke one:
  `node apps/web-admin/.next/standalone/server.js` and curl
  :3001.
- Shared packages export stubbed primitives and types →
  `packages/ui` barrel resolves from both apps;
  `packages/api-client` types resolve via the type-only
  imports (D7/D8).

## Doc & CI touchpoints

- `docs/development.md`: add a "Web apps
  (`apps/web-*`)" section — pnpm bootstrap, dev/build/lint
  commands, ports, standalone smoke.
- `docs/README.md` repository layout: add
  `apps/web-admin/`, `apps/web-tenant/`, `packages/ui/`,
  `packages/api-client/` (already partially listed) lines.
- `docs/tickets/README.md`: move BOOP-34 to landed in the
  landing commit (house convention).
- CI: nothing required by the ticket. Optional follow-up: a
  `build-web.yaml` (typecheck + build + lint) when BOOP-36
  lands real screens; the api-drift workflow needs no
  change.

## Risks / open questions

- Next 14 vs 15/16: ticket pins 14; flag the choice in the
  PR description if a bump happens (D3).
- ESLint 8 + `eslint-config-next` is the version-coherent
  pairing for Next 14; ESLint 9 flat config rides the next
  Next bump.
- Two lockfile worlds (pnpm for web, bun for runner) is
  deliberate; watch for anyone "helpfully" running
  `bun install` at the root — root README/development.md
  should say pnpm is the installer for the web workspace.
- Dockerfiles for the web apps: deferred (D5) — attach to
  the deployment ticket when the UI ships, not here.

## Effort

About one working day: root 1–2h, api-client join 30m, ui
stubs 1h, each app 1.5h, verify + docs 1h.
