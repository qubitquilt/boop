# BOOP-350: receiver — deterministic stratified retrospective sampler

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-429 runs the gate) and the sampler ships disabled.


## Goal

A background loop in the receiver that periodically picks review runs for retrospective analysis and dispatches a Job for each, using a **deterministic quota-based stratified** method.

Deterministic is the load-bearing word. `ORDER BY RAND()` produces a sampled set that cannot be recomputed, so six weeks later nobody can answer "why was this run picked?" or "was the set representative?"

## Background

The receiver runs five background loops today: installations poller, retention, backup, Job reconciler, IngressRoute controller (`main.go:743-786`). Each follows the same contract, documented at the top of `internal/webhook/loops.go`. This is loop six.

No sampling code exists anywhere in the repo — no `ORDER BY RAND()`, no hash-based selection, no reservoir. This is greenfield.

**The strata exist because selection bias is the whole ballgame.** With a 60/15/10/10/5 quota, a naive average across all retrospectives is meaningless: `run_failed` runs are 5% of the sample and 100% failures. Only the `baseline` stratum carries a population claim. The `retro_themes` rollup must always be read per-stratum, and the admin page must refuse to show an unweighted aggregate (BOOP-354).

## Strata and quotas

| Stratum | Quota | Eligibility |
|---|---|---|
| `baseline` | 60% | succeeded, no negative signal — the unbiased denominator |
| `negative_reaction` | 15% | any 👎 in `reactions` joined to a `findings.pk` |
| `low_feedback` | 10% | `review_feedback.rating <= 3` |
| `prior_still_open` | 10% | BOOP-347 data: `fixed = 0` AND `still_open >= 1` |
| `run_failed` | 5% | `status = 'failed'` |

The four signal strata exist so the mechanism doubles as a failure-finder. Sampling only on signals is the cheap high-yield option, but it means the platform never learns about drift or a regression that does not trip a signal — and no unweighted claim about average quality is ever possible.

## Scope

### 1. `internal/store/retrospectives.go` — `SelectRetrospectiveCandidates`

```go
type RetroSampleRequest struct {
    WindowSeed string
    RepoAllowlist []string   // "owner/name"
    Since      time.Time     // run.ended_at >= since
    MaxPerStratum int
}

type RetroCandidate struct {
    RunID    string
    TenantID string
    Owner, Repo string
    PRNumber int64
    HeadSHA  string
    Stratum  RetroStratum
    WindowSeed string
    Rank     int  // position within its stratum, 0-based
}

func (s *Store) SelectRetrospectiveCandidates(ctx context.Context, req RetroSampleRequest) ([]RetroCandidate, error)
```

Implemented as **one CTE query** returning a row-numbered pick per stratum:

```sql
WITH eligible AS (
    SELECT r.id, r.tenant_id, r.owner, r.repo, r.pr_number, r.commit_sha,
           CASE
             WHEN r.status = 'failed' THEN 'run_failed'
             WHEN EXISTS (SELECT 1 FROM feedback_rollup f
                          WHERE f.run_id = r.id AND f.min_rating <= 3) THEN 'low_feedback'
             WHEN EXISTS (SELECT 1 FROM reaction_rollup x
                          WHERE x.run_id = r.id AND x.negatives > 0) THEN 'negative_reaction'
             WHEN EXISTS (SELECT 1 FROM prior_rollup p
                          WHERE p.run_id = r.id AND p.fixed = 0
                            AND p.still_open >= 1) THEN 'prior_still_open'
             ELSE 'baseline'
           END AS stratum
    FROM runs r
    WHERE r.ended_at >= $1
      AND NOT EXISTS (SELECT 1 FROM retrospectives rt WHERE rt.run_id = r.id)
      AND (cardinality($2::text[]) = 0 OR (r.owner || '/' || r.repo) = ANY($2))
),
ranked AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY stratum ORDER BY md5(id || $3)) AS rn
    FROM eligible
)
SELECT ... FROM ranked
WHERE rn <= quota_for(stratum)
```

Four things in that query are deliberate:

1. **`md5(id || windowSeed)`** — deterministic, stable ordering, recomputable. `ROW_NUMBER` over this is reproducible for a given `(windowSeed, allowlist, since)`, so the sampled set is auditable forever.
2. **`NOT EXISTS` against `retrospectives`** — dedup without a join, served by the `UNIQUE (run_id)` index from BOOP-349.
3. **`$2::text[]` allowlist** — empty array means "no repo filter", which is the local-dev default. `cardinality(...) = 0` is the whole gate; no second code path.
4. **The `CASE` order is the precedence rule** and must match the quota table exactly. `run_failed` wins over everything because a failed run is the strongest signal available. `baseline` is the `ELSE` by construction — a run with no signal is baseline, and cannot accidentally become an unstratified leftover.

Quota comes from a per-stratum map in Go, applied as a `CASE rn <= ...` per stratum in the `WHERE`. Passing quota as an array keeps it one round trip.

### 2. `internal/webhook/retrospective.go` — the loop

Copy `StartRetentionLoop` (`loops.go:100`) exactly:

- nil-store guard returning `func() {}`
- `interval <= 0` → `func() {}` (loop off; the same convention `RECONCILER_INTERVAL` and `INGRESS_ROUTE_INTERVAL` use, so "unset means off" is the house style for opt-in loops)
- floor the interval at `time.Minute` so a misconfigured value cannot busy-loop
- **one** `logger.Info("retrospective sampler starting", ...)` with resolved knobs
- `context.WithCancel` child, cancel returned to `main` and `defer`red
- `time.NewTimer(15 * time.Second)` for the first tick, then `t.Reset(interval)` **after** the work — a resettable timer, never a ticker, so a slow tick cannot stack
- per-tick `context.WithTimeout(pollerCtx, 2*time.Minute)` like retention
- per-tick errors are `Warn` and swallowed. The loop never returns an error and is never fatal.

Extract the body to `sampleRetrospectivesOnce(ctx) (int, error)` for unit-testability — the same split `reconcileJobsOnce` (`k8s_reconcile.go:194`) uses.

### 3. Dispatch

For each candidate: `CreateRetrospective` (BOOP-349). On conflict, skip — another sampler won the race. Then `buildRetrospectiveJob` (BOOP-351). A build or submit failure marks the row `failed` with the error and moves on; one bad candidate must not abort the batch.

Log per dispatch:

```go
h.logger.Info("retrospective dispatched",
    "run_id", c.RunID, "stratum", c.Stratum, "window_seed", req.WindowSeed)
```

### 4. Audit

`RecordAuditEvent` per **batch**, not per candidate — one row per tick with the strata and counts:

```go
Action:   "tenant.retrospective_dispatch",
Actor:    "system:receiver",
TargetID: tenantID,
```

`"system:receiver"` is the convention `store/audit.go:61` explicitly names for non-human actions (`"a future 'system' actor string is the right shape for non-human-initiated events"`). Drop the `ip` key — there is no client. `tenant.retrospective_dispatch` sits in the existing `tenant` target-type bucket, so **no change to `ValidAuditTargetType`** (`admin.go:557`) or the hand-duplicated error string at `admin_audit.go:70`. Adding a bucket means editing both and is a trap.

### 5. `main.go` wiring

```go
stopSampler := h.StartRetrospectiveSampler(ctx, cfg.RetroSamplerInterval,
    cfg.RetroRepoAllowlist, cfg.RetroMaxPerWindow)
defer stopSampler()
```

Next to the reconciler at `main.go:758`, before the `BOOP_SMOKE` short-circuit.

Config in the `webhook.Config` literal (`main.go:92-215`), parsed with the existing helpers: `parseDurationEnv("RETRO_SAMPLER_INTERVAL", 0)`, `parseIntEnv("RETRO_MAX_PER_WINDOW", 20)`, and `RETRO_REPO_ALLOWLIST` split on comma. Document in `docs/receiver.md:301-326` and `apps/k8s/base/deployment.yaml:143-478`.

**Default `RETRO_REPO_ALLOWLIST` is the dogfood repo only** — `qubitquilt/boop`. The first cut samples Boop reviewing itself. That gives real artifacts, real reactions, and findings about code the operator controls. Widening to all tenants is a config change, not a code change, and it should happen after the retro's output quality is trusted.

### 6. Feature flag

**Do not gate this through `feature_flags`.** The documented contract is that flags affect runner behavior only, never receiver routing (`migrations.go:680`, `flags.ts:8-10`). A receiver-side sampler consuming `ResolveFeatureFlags` is an explicit departure, and `lib/flags.ts` is currently unwired anyway — nothing in the runner calls `parseFeatureFlags`. The repo allowlist is the gate; it is env-driven, per-cluster, and honest about what it is.

## Non-goals

- **No `ORDER BY RAND()`.** Not here, not anywhere. See Background.
- No LLM work in the receiver. Go has no LLM client in this repo and should not grow one.
- No window-rollover bookkeeping beyond storing `window_seed` on the row. BOOP-349's table is the history; a separate window table is not needed until the quotas need to adapt.
- No per-stratum quota tuning from stored outcomes. The 60/15/10/10/5 split is a starting point to be revised by hand once there is evidence, not a self-adjusting controller.

## Acceptance

- `StartRetrospectiveSampler` returns a non-nil cancel with and without a store, and is safe to call twice (mirrors `loops_test.go`).
- `interval = 0` returns a no-op and starts no goroutine.
- The same `(windowSeed, allowlist, since)` returns the identical candidate list on repeated calls.
- With 20 eligible baseline runs and `MaxPerStratum=5`, exactly 5 baseline rows come back and they are the 5 lowest by `md5(run_id || seed)`.
- A run already in `retrospectives` is never selected.
- A repo outside the allowlist is never selected; an empty allowlist selects across all repos.
- A stratum with zero eligible runs contributes nothing and does not shift another stratum's quota.
- Two samplers picking concurrently produce one `retrospectives` row per `run_id`.
- A candidate whose Job fails to build is marked `failed` with its error and the remaining candidates still dispatch.
- One `tenant.retrospective_dispatch` audit row per tick, actor `system:receiver`.

## Effort

~400 lines including tests. The query is the risky part — five strata, four precedence levels, and a determinism guarantee that will not be obvious to the next reader without the test in Acceptance 3.

## Related

- BOOP-347 — the `prior_still_open` stratum has no data without it
- BOOP-349 — `retrospectives`, `retro_themes`, `UNIQUE (run_id)`
- BOOP-351 — `buildRetrospectiveJob`
- BOOP-354 — per-stratum admin view; the rule that `baseline` is the only population-claim stratum
- `docs/receiver.md` — the loop contract this copies