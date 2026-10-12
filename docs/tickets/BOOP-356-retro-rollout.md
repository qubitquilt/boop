# BOOP-356: receiver — retrospective rollout, spend caps, and ops runbook

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-413 runs the gate) and the sampler ships disabled.


## Goal

Make the retrospective feature safe to leave running unattended, and write down what an operator does when it misbehaves.

A background loop that spends LLM money on an allowlist of repos, in a system with 21 tables and no rollback path, needs three things before it is left alone: a spend cap, a kill switch that is one env var, and a runbook.

## Background

The loop lands disabled — `RETRO_SAMPLER_INTERVAL <= 0` returns a no-op (`loops.go:100`'s convention, same as `RECONCILER_INTERVAL` and `INGRESS_ROUTE_INTERVAL`). That is a deliberate property: **the default state of the feature is off.**

What is missing is the layer between "off" and "unattended". Three failure modes are specific to this feature:

1. **The retro costs more than the reviews.** A retrospective is 3 LLM calls over a packet that includes prompt and response artifacts for every stage. A 25-finding run with 4 experts could be a 400 KB packet. If BOOP-346's cost measurement came back at, say, $0.20 per retro, a 20-per-window quota is $4/window of spend that produces prose nobody reads until a theme crosses a threshold.
2. **The rubric drifts toward "improve the reviewed repo."** The single most important guard in the whole feature is a prompt line, and prompt lines do not fail loudly when they stop working. They just quietly produce the output the feature exists to exclude.
3. **A bad theme gets acted on.** BOOP-354 makes the rollup read-only, but a `high` observation naming a code change is an invitation. Someone will eventually make a `kill_filter.ts` change because 12 retrospectives said so. That may be correct. It should be a decision someone makes on evidence, with the evidence one click away — not a conclusion the loop reached.

## Scope

### 1. Spend cap

Two independent limits, because they fail differently:

| Knob | Env | Default | Bounds |
|---|---|---|---|
| Per-window retro count | `RETRO_MAX_PER_WINDOW` | 20 | hard cap the query enforces (BOOP-350) |
| **Monthly USD ceiling** | `RETRO_MONTHLY_BUDGET_USD` | 5.00 | **the backstop** |

The budget check runs at the **top of each tick**, before any candidate is selected:

```sql
SELECT COALESCE(SUM(retro_cost_usd), 0) FROM retrospectives
WHERE started_at >= date_trunc('month', now())
```

At or over the ceiling → log `Info("retrospective budget exhausted", "spent_usd", …)` and return. Not a warning, not a partial run. The loop does nothing.

This mirrors the tenant budget pattern already in `tenant_config` (`monthly_review_limit` + `budget.on_cap_behavior`), which is the closest existing precedent for a money-bounded loop.

The check reads the shared table, so every replica sees the same sum. The residual race is that two replicas read under the ceiling in the same tick and both dispatch — but `UNIQUE (run_id)` (BOOP-349) means the second one loses the race and skips. The ceiling is therefore respected in aggregate even when both pass the check. Worth a comment in the code, because it reads as a bug until you find the constraint.

### 2. Guard against scope drift in the rubric

Two mechanisms, because one is not enough:

**A mechanical gate** in `runRetroMode` (BOOP-352), before the POST:

- Every `suggested_change` and `claim` is checked against the reviewed run's changed-file list (already in the `diff` artifact). A suggestion naming a path in the reviewed diff **and not** under `apps/runner/`, `apps/receiver/`, `apps/cli/`, `apps/k8s/`, `apps/api/`, `apps/web-*`, `packages/` is dropped with a `scope_violation` note.
- Every observation that survives is re-checked for a non-empty `evidence[]` (BOOP-346's rule, enforced at the boundary rather than trusted to the model).
- Dropped count lands in `notes.scope_violations` so the admin page can show that the guard is firing. **A guard that never fires is indistinguishable from a guard that is broken.**

**A theme-frequency alarm** in the loop tick: if `notes.scope_violations` exceeds 20% of observations across a window, log `Warn`. The rubric is drifting and the prompt line has stopped working.

The mechanical gate is a backstop, not the mechanism. The mechanism is the rubric text. A hard-coded path list in Go will not know about a new top-level directory, and a suggestion phrased as prose ("the summary framing should describe the change rather than the diff") passes every mechanical check while still being about the reviewed repo. Both layers are needed and neither is sufficient alone.

### 3. Ops runbook

`docs/operations.md` gains a "Retrospective sampler" section:

| Item | Content |
|---|---|
| Env table | every `RETRO_*` var, default, and what 0 / empty means |
| **Kill switch** | `RETRO_SAMPLER_INTERVAL=0` + redeploy. One line, no data loss — rows stay, the loop just stops. |
| Budget exhausted | what the log line looks like, and that the loop resumes next month |
| Row stuck at `running` | the BOOP-353 sweep, its deadline, and the SQL to check for strays |
| Empty themes | means the loop is off, the allowlist is wrong, or the rubric is emitting unaggregatable signatures — in that order |
| **High-frequency theme** | the decision checklist: read ≥3 sample retrospectives, check the observation is about Boop, confirm the evidence pointers resolve, then decide by hand. Explicitly: the loop does not change Boop. |
| Theme false positive | delete the theme row, note the signature in the rubric, the next window re-aggregates |

The last two rows are the ones an operator will actually need and the ones with no obvious answer otherwise.

### 4. Metrics

Add to `/metrics` (`internal/webhook/metrics.go`), which already emits Prometheus text:

```
boop_retro_runs_total{stratum,status}
boop_retro_observations_total{subsystem,severity}
boop_retro_cost_usd_total
boop_retro_budget_remaining_usd
boop_retro_scope_violations_total
```

`boop_retro_budget_remaining_usd` is a gauge, which is unusual for this repo — the existing Prometheus surface is export-only. It earns its place because a silent budget exhaustion is otherwise indistinguishable from a quiet week.

### 5. Rollout order

Not code, but it belongs in the ticket:

1. Land BOOP-346 → tune the rubric offline until ≥80% evidence-backed and 0 scope violations (BOOP-346's acceptance)
2. Land BOOP-347 → 348 → 349 → 353 with `RETRO_SAMPLER_INTERVAL` unset. Tables and write path, no producer.
3. Land BOOP-351 → 352 → 355. Job path exists, still not scheduled.
4. Land BOOP-354. Read the data.
5. **Set `RETRO_SAMPLER_INTERVAL=30m` with `RETRO_REPO_ALLOWLIST=qubitquilt/boop` and `RETRO_MONTHLY_BUDGET_USD=2`.** Watch one full window before widening.
6. Widen the allowlist only after a window with zero scope violations and a theme count that looks like themes rather than noise.

Step 5 is a full window — not a smoke test. A single run tells you nothing about whether the *sample* is representative.

## Non-goals

- No auto-filing of tickets from themes. Read-only is BOOP-354's decision and this ticket does not revisit it.
- No automatic quota adaptation. BOOP-350 explicitly defers this; a self-adjusting controller on 300s of data is worse than a hand-set number.
- No per-tenant retrospective budget. The allowlist is the boundary, and per-tenant money is a pricing-ladder question for later.
- No alerting integration. Prometheus text only; whether this cluster has an alertmanager is an infrastructure question outside this repo.

## Acceptance

- With `RETRO_MONTHLY_BUDGET_USD` exceeded, the tick logs the budget line and dispatches nothing.
- The budget query runs before candidate selection — a test asserts zero candidates are evaluated when over budget.
- Two replicas dispatching concurrently still respect `UNIQUE (run_id)` and the ceiling.
- An observation whose `suggested_change` names a reviewed-repo path is dropped and counted in `notes.scope_violations`.
- An observation with an empty `evidence[]` is dropped at the boundary.
- A prose-scoped observation ("describe the change rather than the diff") is **not** caught by the mechanical gate — asserted explicitly, so nobody later mistakes the gate for the mechanism.
- `boop_retro_scope_violations_total` rising past 20% of a window's observations logs a `Warn`.
- `/metrics` emits all five series with the right labels.
- `docs/operations.md` documents the kill switch and the theme-decision checklist.
- `RETRO_SAMPLER_INTERVAL=0` is a no-op with no side effects.

## Effort

~200 lines plus a runbook section. The scope-violation gate is the part with real thought in it.

## Related

- BOOP-346 — the rubric whose failure mode this ticket defends against
- BOOP-349 — the budget query reads `retrospectives.retro_cost_usd`
- BOOP-350 — the loop, the window, the allowlist
- BOOP-354 — the read-only decision, and the `high`-observation invitation that makes the runbook's decision checklist necessary
- `docs/operations.md` — the existing Lease and retention runbooks this follows