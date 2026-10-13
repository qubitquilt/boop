# BOOP-278: ui — shared primitives

## Status

Landed with the phase-10 scaffold (`164a283`, PR #265). Exit-criterion verification: not recorded.


## Goal

Build the shared component library at `packages/ui`. Every
screen in BOOP-281+ consumes these primitives. Build them
first so the screens stay thin.

## Sub-tickets

- 278a: `<KpiCard>` — title, value, delta (vs prior period),
  sparkline. Props typed against the OpenAPI `KpiBlock`
  shape.
- 278b: `<RunStatusBadge>` — pending / running / succeeded /
  failed / canceled. Five color + icon states.
- 278c: `<CostTable>` — sortable, paginated, exportable cost
  table. Columns: count, tokens, prompt cost, completion
  cost, total cost.
- 278d: `<ConfigForm>` — typed config form that takes a Zod
  schema, the current value, and a save callback. Renders
  field-level error messages. Optional preview pane.
- 278e: `<SecretInput>` — write-only password input with
  fingerprint display and rotation stamp.
- 278f: `<TimeRangePicker>` — presets (today, 7d, 30d, 90d,
  custom) + custom datetime inputs.
- 278g: `<RoleGate>` — server component wrapper that returns
  `null` if the session lacks the required role.
- 278h: `<FeedbackForm>` — rating + category dropdown +
  comment + finding-pks multi-select. Posts to the
  feedback endpoint (BOOP-274b).

## Files

- `packages/ui/src/kpi-card/`
- `packages/ui/src/run-status-badge/`
- `packages/ui/src/cost-table/`
- `packages/ui/src/config-form/`
- `packages/ui/src/secret-input/`
- `packages/ui/src/time-range-picker/`
- `packages/ui/src/role-gate/`
- `packages/ui/src/feedback-form/`
- `packages/ui/src/index.ts`

## Exit criterion

Each primitive renders in the Storybook at
`http://localhost:6006` with a default story. `<ConfigForm>`,
`<SecretInput>`, `<FeedbackForm>`, and `<RoleGate>` have at
least one story each showing the error / disabled / forbidden
states.

## Depends on

- BOOP-277

## Stack slot

30.