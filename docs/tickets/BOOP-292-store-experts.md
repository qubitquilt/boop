# BOOP-292: store — experts table + dynamic registry + tier gating

## Status

Landed with the enterprise stack tail (`617a38a`, PR #306). Exit-criterion verification: not recorded.


## Goal

Move expert definitions from
`apps/runner/src/lib/experts/registry.ts` into a Postgres
`experts` table seeded on first receiver start. Each row
holds the expert name, the lens it produces findings for,
the prompt template, the default model + temperature, the
tier it requires, and the per-tier ceiling on the number of
experts per review. The runner reads the resolved expert
list at Job start (via env vars populated by the receiver)
instead of importing the static registry.

This is the foundation for the pricing model: a `solo`
tenant can run a small set of cheap experts; an
`enterprise` tenant can run more, including premium
experts (e.g. deep-analysis, security-audit).

## Sub-tickets

- 292a: `experts` table. New migration adding:
  - `name text pk` — the expert's slug
    (`regression-hunter`, `test-quality`, etc.).
  - `display_name text not null`.
  - `description text not null` — one-paragraph summary;
    shown on the tenant settings page's "lenses" tab.
  - `lens text` — nullable; the lens file the expert
    produces findings for. Null when the expert is in
    development.
  - `prompt_template jsonb not null` — the full expert
    system prompt as JSON. Shape:
    `{name, role, system_prompt, output_schema, examples:
    [{input, output}[]}`. The `system_prompt` is a template
    the runner fills with PR context at dispatch time.
  - `model_default text not null` — the OpenRouter model id
    to use unless the tenant overrides via
    `tenant_config.models`.
  - `temperature_default numeric(3,2) not null default 0.2`.
  - `tier_min text not null` — one of `solo`, `power_solo`,
    `team`, `enterprise` (matches BOOP-260). A solo tenant
    cannot dispatch a team-tier expert.
  - `max_concurrency int not null default 4` — the dispatch
    pool's concurrency cap for this expert. The runner
    reads it via `BOOP_EXPERTS_JSON` and limits parallel
    LLM calls accordingly.
  - `enabled boolean not null default true` — global kill
    switch. The admin can disable an expert without
    deleting the row.
  - `created_at timestamptz not null default now()`,
    `updated_at timestamptz not null default now()`.

- 292b: `tier_expert_quotas` table. New migration:
  - `tier text pk` — one of `solo`, `power_solo`, `team`,
    `enterprise`.
  - `max_experts_per_review int not null` — the ceiling.
  - `description text not null` — what this tier means
    (one line, shown on the admin settings page).
  Seed values:
    | tier        | max_experts | description                                |
    |-------------|-------------|--------------------------------------------|
    | solo        | 3           | Basic tier; cheap experts only             |
    | power_solo  | 5           | Power user; adds deep + design-pattern     |
    | team        | 8           | Multi-user dashboard; adds team-tier       |
    | enterprise  | 12          | Custom plan; full expert pool + override   |

  The daily/monthly review caps are NOT duplicated here —
  `tenants.daily_review_limit` and
  `tenants.monthly_review_limit` are the source of truth
  (BOOP-210/231); this table only owns the per-review
  expert count ceiling. The two views
  (`/api/admin/metrics` and the tenant settings page)
  surface them separately so an admin can tune the
  expert ceiling without touching the review cap.

- 292c: seed the seven v2 experts. New file
  `apps/receiver/internal/store/experts_seed.go`. Inserts:
  - **Existing six** (carried over from
    `apps/runner/src/lib/experts/registry.ts`):
    - `regression-hunter` (lens: `review-deep`, tier:
      `power_solo`, prompt template = the current
      `agents/review-deep.md` content).
    - `test-quality` (lens: `review-test-quality`, tier:
      `solo`).
    - `api-design` (lens: null, tier: `team`, lens file in
      development).
    - `error-handling` (lens: `review-error-handling`, tier:
      `solo`).
    - `design-pattern` (lens: `review-design-pattern`, tier:
      `power_solo`).
    - `readability` (lens: `review-readability`, tier:
      `solo`).
  - **One new** for v2:
    - `security-audit` (lens: `review-security`, tier:
      `team`, prompt template = a fresh agent that scans for
      common security smells; gated behind `team` so solo
      tenants don't accidentally pay for it).
  Seed is idempotent (`ON CONFLICT (name) DO NOTHING`).
  The fixture files live at
  `apps/receiver/experts/{name}.json` and are read at boot
  from the receiver's `embed.FS`.

- 292d: resolve experts per tenant. New function in
  `apps/receiver/internal/store/experts.go`:
  `ResolveExperts(ctx, tenantID, classificationHint) ([]Expert,
  error)`. The function:
  1. Loads the tenant row.
  2. Loads the tenant's effective tier from
     `tenants.plan` (BOOP-260's enum).
  3. Loads the tier quota from `tier_expert_quotas` for
     `max_experts_per_review`.
  4. Selects from `experts`:
     `WHERE enabled = true AND tier_min IN (<all tiers
     <= tenant.tier>)`.
  5. If `tenant_config.default_lens_set` is non-null,
     intersect with the lens set (a tenant can only
     disable experts by name; they cannot enable a
     tier-gated expert). If `default_lens_set` is null,
     keep the full tier-eligible list.
  6. If `default_lens_set` is null, applies the
     classification hint (PR type from `classify`) to
     pick the default per-type set. Reuse the current
     `PR_TYPE_EXPERTS` table from
     `apps/runner/src/lib/experts.ts` (now moved to a
     `default_expert_sets jsonb` column on
     `tier_expert_quotas` or a separate
     `pr_type_experts` lookup table — see
     implementation note below).
  7. Orders by `display_name asc` for determinism (so
     the cap cut is reproducible across invocations).
  8. Caps the result at `max_experts_per_review`.
  Returns the slice.
  **Implementation note:** the
  `PR_TYPE_EXPERTS` map currently lives in
  `apps/runner/src/lib/experts.ts`. Moving it to the
  receiver DB is out of scope here — 292 ships with a
  receiver-side copy (a small Go map) that mirrors the
  current v1 mapping. A future ticket moves it to a
  `pr_type_experts` table for full admin override.

- 292e: thread experts through the Job. In
  `apps/receiver/internal/webhook/jobbuilder.go`, set:
  - `BOOP_EXPERTS_JSON` — JSON-encoded array of the
    resolved experts. Each entry is the row + the
    resolved prompt template.
  - `BOOP_EXPERT_QUOTA` — the `max_experts_per_review`
    value (the runner uses it as a sanity check; the
    receiver already enforced it, but the runner wants
    it for the dispatch log).
  - `BOOP_EXPERTS_TIER_MIN` — the tenant's effective
    tier. The runner logs it at Job start.

- 292f: runner consumes the new env. In
  `apps/runner/src/lib/config.ts`, add `experts []Expert`
  and `expertQuota int` fields. Replace the static
  `EXPERTS` and `EXPERT_POOL` constants in
  `apps/runner/src/lib/experts/registry.ts` with a
  runtime lookup: at Job start, build a `Map<string,
  ExpertFn>` from the env-supplied `experts` array.
  Each expert function uses the env-supplied prompt
  template instead of the hard-coded
  `buildExpertPrompt`. The dispatch path
  (`runExperts`, `pickExperts`) reads the env-resolved
  list and filters by the PR type's preferred set, then
  by tier ceiling.
  The lens file map (`LENS_TO_EXPERT`,
  `EXPERT_TO_LENS`) becomes derived from the env-supplied
  list. The lens files (`agents/review-*.md`) stay on
  disk; they are read by the expert function to fetch
  any text the prompt template references.

- 292g: admin API for expert CRUD. Register:
  - `GET /api/admin/experts` — list with filter
    (`tier_min`, `enabled`).
  - `GET /api/admin/experts/<name>`.
  - `PATCH /api/admin/experts/<name>` — update
    `prompt_template`, `model_default`,
    `temperature_default`, `tier_min`, `enabled`,
    `max_concurrency`. Writes an
    `audit_events` row tagged
    `expert.<name>.update` with the diff.
  - `PATCH /api/admin/tiers/<tier>` — update
    `max_experts_per_review`, `daily_review_cap`,
    `monthly_review_cap` (the BOOP-231 cap enforcement
    reads from this table going forward).
  All gated on `platform_admin` (BOOP-251d).

- 292h: enforcement at submit time. In
  `apps/receiver/internal/webhook/handler.go`, before
  `submitJob`:
  1. Call `ResolveExperts(ctx, tenantID, classification)`.
  2. If the result is empty (all candidates tier-gated or
     disabled), return 422 with a clear message — the
     webhook logs the reason.
  3. If the result has fewer entries than the previous
     count (a tenant downgraded), no action; the next Job
     just gets fewer experts.
  4. Compute the resulting `expert_count` and surface it
     on the run summary page so the user sees "5 experts
     ran (cap was 8 for Team)".

- 292i: tenant settings integration. The tenant settings
  UI gains two new fields under
  `/t/<slug>/settings/lenses` (BOOP-282c):
  - A toggle list of `experts.name` rows (the new DB-
    driven set), with the tier ceiling displayed
    ("3 of 5 enabled; ceiling 5 for Power Solo").
  - The lens picker becomes a derived view: a tenant
    enables an expert by name; the corresponding lens is
    shown for context but is not what the system stores.

- 292j: tests. Add coverage in
  `apps/receiver/internal/store/experts_test.go` and
  `apps/runner/src/lib/experts/registry_test.ts`:
  - `ResolveExperts(solo tenant, "feature")` returns 3
    experts (the solo-tier subset).
  - `ResolveExperts(power_solo tenant, "feature")`
    returns 5.
  - `ResolveExperts(team tenant, "feature")` returns 8.
  - Disabling `regression-hunter` removes it from the
    solo tenant's resolved set.
  - The runner's `runExperts` honors `BOOP_EXPERTS_JSON`
    with no import-time constants.
  - `max_experts_per_review` is enforced even if the
    tenant enables more in `default_lens_set`.

## Files

- `apps/receiver/internal/store/migrations.go` (add
  `experts` + `tier_expert_quotas` + extend `tenant_config`)
- `apps/receiver/internal/store/experts.go` (new helpers)
- `apps/receiver/internal/store/experts_seed.go` (new)
- `apps/receiver/experts/{regression-hunter,test-quality,api-design,error-handling,design-pattern,readability,security-audit}.json`
  (new; the fixture files)
- `apps/receiver/internal/webhook/jobbuilder.go` (set
  `BOOP_EXPERTS_JSON`)
- `apps/receiver/internal/webhook/handler.go` (enforce the
  ceiling at submit)
- `apps/receiver/internal/webhook/admin_experts.go` (new;
  the admin CRUD handlers)
- `apps/receiver/internal/webhook/admin_tiers.go` (new)
- `apps/receiver/internal/webhook/handler.go` (route
  registration)
- `apps/runner/src/lib/config.ts` (read the new env)
- `apps/runner/src/lib/experts/registry.ts` (replace the
  constants with env-derived maps)
- `apps/runner/src/lib/experts.ts` (use the env-supplied
  prompt templates)
- `apps/runner/src/lib/experts/registry_test.ts` (new
  coverage)

## Exit criterion

On first receiver start, the `experts` and
`tier_expert_quotas` tables are populated. A `solo` tenant
running a `feature` PR dispatches three experts; the next
Job's logs show `experts=3 tier_min=solo ceiling=3`. A
`power_solo` tenant dispatches five; an `enterprise` tenant
dispatches up to twelve. Disabling `regression-hunter` via
the admin API removes it from the next Job's dispatch set
across all tenants. Updating the `team` tier's
`max_experts_per_review` from 8 to 6 takes effect on the
next Job's enforcement. The homelab tenant (plan:
`power_solo`) gets the expected five-expert dispatch.

## Depends on

- BOOP-290 (Postgres).

The expert registry is structurally independent from
BOOP-291 (personas). The persona body is injected into
the prompt_template at runner dispatch time, not at
expert CRUD time — so 291 and 292 can land in either
order. Landing order is `291 → 292` only because the
persona addendum's `notes` field is a natural source of
expert-specific guidance that 292's runner can render
verbatim in the dispatch log.

## Stack slot

44 (after BOOP-291).

## Note

The v2 lineup is six carried-over experts + one new
(`security-audit`). Removing one (e.g. `api-design` if the
lens file never lands) is `enabled=false`, not a row delete
— the history tables reference expert names and the FK
shape is loose by design.

### UI extensions

The tenant settings UI's `/t/<slug>/settings/lenses` page
(BOOP-282c) gets reworked without changing ticket scope:
- The lens list becomes the active experts list (the rows
  from `experts` resolved for the tenant's tier).
- Each row shows: name, display_name, description, tier
  badge, current enabled/disabled state.
- The "Add custom lens" button is removed — custom lenses
  remain unsupported in v2. Future ticket (post-stack).
- The page header shows
  `3 of 5 enabled · ceiling 5 for Power Solo`.
- Per-expert toggling PATCHes
  `tenant_config.default_lens_set` (the column already
  exists per BOOP-270; the patch shape becomes
  `{default_lens_set: ["test-quality", "error-handling",
  "readability"]}` instead of the legacy lens-name list).

The tenant settings UI's
`/t/<slug>/settings/models` (BOOP-282b) gains an
"expert models" subsection: a per-expert override table
where the tenant can swap `model_default` and
`temperature_default` for individual experts. PATCHes go
through `tenant_config.models` with an extended shape
that includes `experts.<name>` overrides. The receiver
enforces the override ceiling per tenant tier (the
override cannot bump a `solo`-tier expert to a model the
tier cannot afford — same gate as 291's tier check).