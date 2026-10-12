# BOOP-381: web-tenant — home and runs list

## Status

Landed with the PR entity wave (PR #380; `f996e54`). Exit-criterion verification: not recorded. e2e/30-tenant.spec.ts coverage landed with the wave (19 tests green against the mock receiver).


## Goal

Fix the two list surfaces the tenant looks at most: the wrong
columns on home, and a dead Duration column on runs.

## Background

**Home shows the wrong things.** Four KPI cards — Reviews today,
**Success rate**, Cost this month, Active members — and a recent
runs grid whose columns are PR, Status, **Model**, Cost, Started.
Success rate is a platform-admin concern; the model is not
relevant on a homepage.

**Runs has a dead Duration column and a redundant Title column.**
`runs/page.tsx:272` renders `run.duration_ms`, and that field is
never populated: `runs_post.go:291-300` **deliberately** refuses
to stamp it (`// QUB-113 / EH-003: do NOT stamp duration_ms. ...
The UI's durMS() falls back to EndedAt - StartedAt when
DurationMS is nil`) and `k8s_reconcile.go:251` passes `nil`. So
the column renders `—` for essentially every run. The
`durMS()` fallback the comment relies on was never written.

**"Succeeded" reads as a warning.** As a tenant, "succeeded"
implies something might have failed. "Completed" does not.

**Rows are not clickable**, so the runs list is a dead end.

## Scope

1. **Home:** drop the Success rate KPI. Drop Model from the
   recent-runs grid. Add duration.
2. **Runs list:**
   - The PR column becomes the **PR title**, with `owner/repo#N`
     as a subtitle beneath it.
   - Drop the separate Title column.
   - `succeeded` renders as **completed**. **Display label only** —
     the wire enum stays `succeeded`, because
     `types.gen.go` / `types.gen.ts` are generated and the
     retrospective queries read the stored value.
   - `failed` **stays visible**. A tenant still needs to know their
     PR was not reviewed; hiding it would be worse than a label
     that reads slightly clinical.
   - Rows are clickable and land on the run detail page.
   - Full width (BOOP-379).
3. **`runDurationMs(run)` helper** in `lib/client-api.ts`: prefer
   `duration_ms`, fall back to `ended_at - started_at`. This is
   the fallback `runs_post.go:291-300` already documents and
   expects. One helper, used by both pages, so the two cannot
   drift.

## Non-goals

- **Do not start stamping `duration_ms`.** The existing comment is
  explicit that the UI is meant to derive it; changing the write
  path is a separate decision with its own cost.
- No change to the model column on the runs list. Only the
  *homepage* loses it.
- No change to the filters or the cursor pagination.

## Acceptance

- `pnpm --filter @boop/web-tenant lint`, `typecheck`, `test` green.
- Duration renders for a completed run with a populated
  `ended_at`, and shows `—` for an in-flight one.
- A completed run renders "completed", never "succeeded".
- Clicking any row navigates to that run's detail page.
- Home shows no Success rate card and no Model column.
- `e2e/30-tenant.spec.ts` fixtures updated for the new column set.

## Related

- BOOP-379 — full width and the clickable-row affordance.
- BOOP-380 — the PR view the PR column's title links toward.
- BOOP-382 — the run detail page a row navigates to.