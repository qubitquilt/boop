# BoopPr Tickets

Tickets for the multi-tenant conversion and the Next.js UI split.
Each ticket maps to one commit in the stack. Read in order;
later tickets depend on earlier ones.

## Status

- **Landed:** BOOP-200, 201, 202, 203 (`d3afd81`, plus review
  fix-ups `325a309`, `7315d8f`). See
  `docs/retros/2026-08-31-pr221-7031b93.md` for the review
  that drove the fix-ups.
- **Landed:** BOOP-210, 211, 212, 213, 214, 215, 216
  (`fe55231`, PR #230). Tenant foundation wave: schema +
  per-Job HMAC tokens + per-tenant PVC + Lease serialisation.
  See `docs/operations.md` for the BOOP-216 Lease runbook.
- **Landed:** BOOP-240 (`10014c6`). Path-based webhook
  routing wave: per-tenant `/webhook/{slug}` entry point
  with slug-first HMAC verify (no legacy fallback), Traefik
  `IngressRoute` controller emitting one `boop-webhook-<slug>`
  CR per tenant, legacy coexistence at `/webhook/legacy` for
  the BOOP-241 migration window.
- **Landed:** BOOP-241 (`a60e19f`). Per-tenant GitHub App
  onboarding wave: `installation` /
  `installation_repositories` events land on the same
  `/webhook/{slug}` path, encrypt the per-tenant App
  credentials via KMS, run `OnboardTenantRepo` for each
  repo, upsert the admin `tenant_memberships` row, and
  reply with `X-Boop-Session-Setup: <jwt>` carrying a 24h
  HS256 session JWT (BOOP_SESSION_JWT_SECRET) so the
  installer's browser lands on /t/<slug>/home
  authenticated.
- **Landed:** BOOP-250 (`18097cf`). GitHub OAuth user
  flow + session JWT wave: new `internal/auth` package
  with `/auth/tenant/{slug}/login` +
  `/auth/tenant/{slug}/callback` (CSRF nonce cookie,
  code exchange via the KMS-decrypted per-tenant
  `client_secret`, `tenant_memberships` gate with a 403
  "not a member" page), the `boop_session` cookie
  (HttpOnly / Secure / SameSite=Strict, 24h HS256 JWT
  signed with BOOP_SESSION_JWT_SECRET), `/auth/logout`
  with an in-memory jti revocation list, the
  `RequireSession` middleware + `ClaimsFromContext`, and
  refresh-on-use under 6h remaining. The webhook install
  handler now mints through the same shared
  SessionManager, so the install header and the OAuth
  callback produce byte-identical claims; `/api/me`
  echoes the verified claims.
- **Landed:** BOOP-251 (`72dde2a`). RBAC wave:
  `RequireTenantRole` gates every `/api/tenants/<id>/*`
  route on a store-backed membership lookup cached 60s in
  an LRU keyed by (user_id, tenant_id) — store is
  authoritative, negatives cached, failures fail closed,
  unknown tenant and insufficient role share one 403
  shape. `RequirePlatformAdmin` gates `/api/admin/*` on a
  `platform_admin` claim stamped at mint/refresh from
  BOOP_PLATFORM_ADMIN_IDS. First endpoints on the surface:
  `GET /api/tenants/{id}`, `GET /api/tenants/{id}/runs`
  (store filter), `GET /api/admin/metrics`; BOOP-273/274/
  275 hang the rest of the matrix off the same
  middlewares.
- **Landed:** BOOP-260 (`eb32671`). Pricing ladder wave:
  the four tiers (Solo $15 / Power Solo $100 / Team $400 /
  Enterprise custom) live in one `PlanSpec` table
  (`internal/store/pricing.go`) that docs/pricing.md
  publishes and the code enforces — onboarding stamps the
  Solo rung (1 GB PVC per repo, 5 reviews/day, boop-low),
  the homelab seed stamps Power Solo (30 GB, 50/day,
  boop-medium), and `GET /api/tenants/<id>` carries the
  `plan_limits` block the billing page (BOOP-285c) will
  render. The uncapped-by-default gap (BOOP-231 reads
  limit<=0 as no cap) is closed for every self-serve tier.
- **Landed:** BOOP-270 (`86d9ba2`). Tenant-config wave:
  migration v12 adds `tenant_config` (one row per tenant;
  persona, models, default lens set, budget, runner
  image/resources, setup manifest, retention, repo
  allowlist, custom lenses as JSON documents). Store
  helpers: `GetTenantConfig`, `UpsertTenantConfig`,
  `PatchTenantConfigField` — an atomic
  `json_patch` merge-patch per field with an
  `audit_events` row (`config.<field>.update`) carrying
  the actor + old/new diff. The homelab seed writes the
  Boop-persona config row. JSON columns are SQLite TEXT
  until BOOP-290 retypes them JSONB.
- **Landed:** BOOP-271 (`f9651f5`). Review-feedback wave:
  migration v13 adds `review_feedback` (store-minted
  UUID id, run + tenant FKs with CASCADE, rating 1..5,
  five CHECK-constrained categories, nullable comment,
  nullable `finding_pks` JSON array validated against
  `findings.pk` at write). Helpers: `RecordFeedback`,
  `ListFeedbackForRun`, `ListFeedbackByUser`
  (keyset-paginated), `FeedbackRollupByLens` — the
  lens-tuning dataset joining through
  `json_each(finding_pks)` with distinct-event counting.
  The POST endpoint lands in BOOP-274b behind session +
  RBAC.
- **Landed:** BOOP-272 (`3b24061`). Tracked-PRs wave:
  migration v14 adds `tracked_prs` (composite
  `(tenant_id, owner, repo, pr_number)` PK; state + review
  status CHECK-constrained; `last_review_run_id` anchors
  the in-flight review, SET NULL on run prune). The
  webhook upserts on EVERY `pull_request` event before the
  review gates (never touching `review_status`); submitJob
  marks `in_flight` anchored on the Job name; the
  reconciler's terminal pass completes `reviewed` /
  `failed` by the run anchor, which a newer review
  re-pointing the anchor shields from stale writes.
  Helpers: `UpsertTrackedPR`, `GetTrackedPR`,
  `MarkPRReviewStatus(+ByRun)`, `ListTrackedPRs` (repo /
  mine / status / window filters, keyset cursor). The
  UI-data wave (270/271/272) is complete.
- **Landed:** BOOP-273 (`8a3e3c4`). Tenant-config API
  wave: `GET /api/tenants/<id>/config` returns the full
  `tenant_config` row; `PATCH /api/tenants/<id>/config/<field>`
  applies a schema-validated, RFC-7396-merged update to
  one field, audited with actor + RFC 6902 patch + IP.
  Both behind `RequireSession` + `RequireTenantRole(admin)`
  (member PATCHing the same path returns 403 — the exit
  criterion's RBAC check). The new `internal/tenantconfig`
  package owns the per-field validators (one file per
  field, the ticket's `schemas/` split); `budget.on_cap_behavior`
  outside `pause|continue|continue_bill_overage` returns
  422 with the field + reason. `submitJob` reads the live
  tenant_config row AFTER the BOOP-231 cap check and
  inlines persona / models / budget / runner image as
  `BOOP_*_JSON` env vars on the next Job, so a UI edit
  reaches the runner without a deploy.
- **Landed:** BOOP-274 (`edb0f6a`). Feedback + PRs +
  reports + audit + KPI API wave: eight endpoints hang
  off the BOOP-251 RBAC middlewares. The store grows a
  v15 migration adding `tracked_prs.triggered_by_user_id`
  + `triggered_by_login` (and the by-user report index),
  a tenant-scoped audit listing helper, the four
  dimension reports, and the KPI block; the receiver
  pulls `submitJobCore` out of `submitJob` so the
  webhook path and the BOOP-274c on-demand POST share
  one write-free core and render their own wire shape
  (a single handler now answers the cross-tenant +
  rate-limit-after-validation + `claimJobSlot`-before-submit
  + `errBuildJobSpec`→400 concerns without re-introducing
  them in the other).
- **Landed:** BOOP-220, 221, 222, 230, 231 (`b46a4cf`, PR #231).
  Artifacts + tier wave: RustFS StatefulSet + bucket (220),
  receiver artifact presign endpoints (221), runner artifact
  capture + upload per call (222 — the `lib/artifacts.ts`
  module; wired into the call path in the wave-1 branch:
  222b–e record prompt/response, diff, and tool invocations
  from `callOpenRouter` + `buildAgentTools`, and
  `postRunnerTelemetryIfAny` flushes the end-of-run index),
  PriorityClass definitions (230), tier enforcement —
  per-tenant PriorityClass + daily cap with a `rate_limited`
  ack (231).
- **Landed:** BOOP-275, 276, 325, 326, 328 (wave-1-api-completion
  branch). Admin metrics + audit + billing + tenant
  management endpoints (275), the OpenAPI 3.1 spec + two
  codegen targets + drift CI + redocly lint (276), the
  unified /api/admin/ auth model (325), TenantRuns
  limit/status 400s (326), and live memberships on
  /api/me/tenants (328).
- **Landed:** BOOP-277, BOOP-278 (phase-10 UI scaffold +
  primitives). pnpm-workspace + Turborepo v2 at the root
  (runner stays bun-native outside the workspace); two
  Next.js 14 App Router apps — `apps/web-admin` (:3001)
  and `apps/web-tenant` (:3002) — as route shells with
  standalone bundles, pass-through middleware
  placeholders, and type-only imports proving the
  `@boop/api-client` link; `packages/ui` ships the eight
  primitives (KpiCard, RunStatusBadge, CostTable,
  ConfigForm, SecretInput, TimeRangePicker, RoleGate,
  FeedbackForm) with Storybook on :6006 and stories
  covering the error/disabled/reason-required/forbidden
  states. Dockerfiles + k8s wiring for the web apps are a
  follow-up (BOOP-277 D5).
- **Landed:** BOOP-279, BOOP-286, BOOP-287 (phase-11 admin
  UI wave; branch `phase-11/admin-ui`). Admin SSO: the
  receiver-hosted OIDC flow (`/auth/admin/login` +
  `/auth/admin/callback`, go-oidc ID-token + nonce verify,
  `platform_admins` migration v16, the distinct
  `boop_admin_session` cookie, RequireSession fallback,
  receiver-rendered 403 for non-admins) + the tenants list
  (same-origin proxy rewrites, jose-verified middleware
  gate → `/login?return=`, api-client `admin.ts`, the
  shared DataTable + csv primitives). Tenant detail
  (286): the ten-tab `/tenants/[id]` screen over the
  thin admin mirrors (repos + members read-only, the rest
  same-handler-different-gate), offboard (`DELETE
  /api/admin/tenants/{id}` — IngressRoute + PVC + Lease
  deletes, migration v17 stamps, in-flight 409 refusal),
  the pause-ack split (tenant pause = rate_limited class
  on the webhook path), and the audit-derived
  platform-override badge. Platform views (287): the
  feature_flags store + settings endpoints (migration
  v18; `BOOP_FEATURE_FLAGS_JSON` stamped at submitJob and
  zod-parsed by the runner's lib/flags.ts), the
  platform_admins management surface, the model-mix
  aggregation, the secret-rotation fingerprints, and the
  /metrics (+ deep dives) / /audit / /billing / /settings
  pages. Verified end-to-end on a local receiver +
  web-admin pair (minted admin cookie → tenants list,
  pause → rate_limited ack, override →
  admin.config.persona.override row, flag toggle → Job
  env stamp).
- **Landed:** BOOP-280 → 285 (phase-12 tenant UI branch,
  `phase-12/tenant-ui`). First reviewable tenant
  surface + settings + reports: GitHub OAuth gate in
  Next.js middleware (jose HS256 verify + claim-snapshot
  membership with a live /api/me/tenants fallback) and the
  same-origin /api + /auth proxy (280); tenant home (three
  parallel server fetches → four KPI cards + recent runs)
  and the cursor-paginated runs list with repo/status/
  mine/triggered_by filters (280); run detail with
  summary/findings/telemetry/artifacts/feedback/history
  tabs over three new member-gated store-read endpoints —
  `GET /api/tenants/{id}/runs/{runID}`, `.../findings`,
  `.../telemetry` — plus the findings/telemetry schema
  additions (281); the settings config screens (persona
  with a client-side preview, per-stage models with a
  receiver-held-key OpenRouter probe
  `POST /api/tenants/{id}/models/test`, skills toggled
  over the session-gated `GET /api/skills` catalog)
  against zod mirrors of the internal/tenantconfig
  validators — the ticket's "lenses" wording is the
  pre-rename vocabulary, spec names win (281/282); the
  infra settings screens (budget meters, runner image +
  resources, a browser-validated `.boop/setup.yaml`
  editor over the extracted JSON Schema with one fixture
  pinned against the runner's validator, and the secrets
  screen) backed by the `tenant_secrets` table (schema
  v19; renumbered from v16 when the branch rebased over
  the admin wave), KMS-envelope GET/PUT endpoints, a
  `secret.update` audit action, and `submitJob`
  injecting the decrypted per-tenant OpenRouter key as
  `BOOP_OPENROUTER_API_KEY` (platform key stays the
  fallback; runner prefers it over the mounted file)
  (283); repos + members management screens over new
  tenant-scoped endpoints reusing the BOOP-214 onboarding
  core, GitHub invite-by-login through the tenant's App
  installation, the store-enforced last-admin guard
  (`store.ErrLastAdmin` → 409, mirrored in the UI), and
  the tenant audit screen with TimeRangePicker filters +
  CSV export (284); zero-dep SVG chart primitives
  (TimeSeriesChart, BarSeriesChart, DonutChart) +
  PrStatusBadge in packages/ui with stories, and the
  reports (dimension-switched per spec's by-model/by-skill/
  by-user/by-repo — the ticket's "by-lens" wording predates
  the rename), PRs feed with per-row on-demand "Review now"
  (429/409 ack surfaces as status text + run link), and
  billing pages (285).
- **Landed (unverified rubric):** BOOP-346 → 356 (`f426c63` …), the
  self-improving retrospective wave. All eleven tickets are implemented,
  typechecked and tested. **The rubric itself is unvalidated**: BOOP-346's
  exit criterion requires measuring evidence-citation rate, scope
  violations and per-retro cost against a real corpus, and that was not
  run (no `OPENROUTER_API_KEY`, no `~/.boop/reviews/` bundles in the
  implementing environment). The sampler also ships **disabled** —
  `RETRO_SAMPLER_INTERVAL` unset. See the retrospective section below.
- **Future (not in this stack):** BOOP-300, 301, 302, 303, 304,
  305, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327,
  328, 329, 330, 331, 332, 333, 334, 336, 337, 338, 339, 340,
  341 (305 covers runner LLM-call retries — classifier empty-text
  and expert-failure fallbacks; from the 2026-09-04 review-all
  audit. 317/318 come from the 2026-09-16 multi-run metadata
  audit of PR #233; 319–324 come from the 2026-09-17 retro of
  the higharc/canon#5 review run; 325–328 come from the
  2026-09-17 Boop review of the PR #233 docs sync; 329–334 come
  from the 2026-09-17 retro of the last ten review runs.
  336–341 are the CodeGraph capability wave — a persistent
  per-repo symbol graph on the tenant PVC plus the agent tool that
  queries it. 407–414 are the auto-fix wave — a flag-gated
  fix-and-commit pass that closes with an automatic re-review of
  its own commit.)
- **Landed:** BOOP-383 → 395, the operations-visibility wave
  (single squashed wave commit, per the 306→316 precedent).
  The global admin read surface (383/384), run_stats
  persistence + the runner's stats POST (385/386), the
  persisted run log + its admin read (387/388), the SSE live
  stream (389), the log viewer + polling hook (390), the
  system-health endpoint + page + real home + wired metric
  deep-dives (391/392), the session-gated rerun (393), the
  cancel control (394 — maintainer decisions settled: new
  `canceled` status, cap-exempt, spend left recorded,
  platform-admin-only), and the legacy-surface gate (395 —
  maintainer decision: gate them all; `RUNNER_TOKEN` removed).
- **Landed:** BOOP-306 → 316 (`4ffe6ff`, squashed from
  `feature/local-run-improvements`; authored there as per-ticket
  commits — 312 `e1ad74d`, 313 `333c35e`, 314 `8d18b2a`,
  315 `3644edb`, 316 `316cb85`; 307/308 follow-ups `00917bf`,
  `721e111`, `d278cf3`). OpenRouter + audit-hardening wave from
  the 2026-09-09 audits: aggregate usage via getUsage() (306),
  SDK-native retries replacing the manual 402/429/5xx loop (307),
  sdk.ts call simplifications (308), promptCacheKey prompt
  caching (309), OpenRouter module hygiene (310), agent SDK 0.11
  upgrade + per-tool hardening (311), provider routing + model
  fallback arrays wired from BOOP_OPENROUTER_MODEL_FALLBACKS /
  BOOP_OPENROUTER_PROVIDER_* env (312), per-expert failure
  detail surviving into expert-failures.json +
  expert-failures-detail.json via serializeExpertFailure (313),
  zod pinned 4.4.3 to dedupe with @openrouter/agent (314),
  per-stage stream thoughts to disk under
  `<outDir>/streams/<runId>/<stage>/` (315), and the audit
  economy fixes — `go env <var>` tool-guard exemption,
  narrator reconcile-don't-re-run guidance, validator evidence
  feed + per-verdict `validatorReason`, small-drift polisher
  budget (316).
- **Landed:** BOOP-341..340. Decisions API (Jev) wave: a typed
  decision client (`lib/decisions/`) replacing
  prompt-and-parse at the classifier and the validator, plus four
  backstops for decisions already smuggled through prose and six
  new decisions that ship dark. No new secret and no manifest
  change — same OpenRouter account and key, and `openrouter.ai`
  was already in the runner egress allowlist. See
  [runner.md](../runner.md#decisions-api-jev) for the wire shapes,
  the two `noul`-has-no-confidence gotchas, the breaker, and the
  threshold table.
- **Implemented, awaiting review (out-of-stack):** BOOP-363 →
  367, the signup gate wave, on `brave-toucan` (363 `e4f5d20`,
  364 `2dd3a1b`, 365 `b1d1dcb`, 366 `3d4357b`, 367 `2ce67f5`).
  From a review of the BOOP-BETA-1 allowlist. Two findings
  came out of that review and both shipped first: a rejected
  install produced **no tenant row**, which silently removed
  the daily cap and ran the Job on the platform OpenRouter key
  (363), and `KeepLegacyWebhookSecret` gated nothing — it was
  read by a log line and nothing else, while the fallback it
  documents was live in production (363). 364 makes `paused`
  writable only through `PauseTenant`, because
  `UpsertTenant`'s conflict clause rewrote it unguarded on
  every `installation.updated`. 365 then drops the allowlist
  entirely: installs provision a real tenant, deactivated,
  with PVCs deferred to `resume`. 366 and 367 are the two
  surfaces that describe it. See "Signup gate wave" below.
- **Landed (this branch, unpushed):** BOOP-407 → 414, the
  auto-fix wave, from the 2026-10-11 product planning
  session. One commit per ticket through the docs commit:
  407 `38a9ee6`, 408 `d49f792`, 409 `a51c856`, 410 `1bd1fc9`,
  411 `3165abf`, 412 `a87d5ba`, 413 `1a1cfcc`, 414 `de9d64d`.
  Two review fixups ride above the docs commits (F1 the
  trailer-matcher agreement, F2 the cache-env drift guard) —
  the wave's own dogfood review found them, they are the
  fixup-commits convention, not extra tickets.
  The `auto_fix` feature flag turns the review's last mile
  into a bounded fix-and-commit pass: mechanical findings
  fixed in the working tree, verified by the repo's own test
  suite through the existing `run_command` surface,
  committed once as `BoopPr[bot]`, pushed to the PR branch,
  and closed out by an automatic re-review of the fix commit
  (depth of one). Flips product.md's "What Boop will not
  do: write the fix". See "Auto-fix wave" below. What stays
  open here is 414's external half only: the console flip
  (Contents read & write), the flag-row PUT at rollout_pct
  10, and the dogfood run — the code is correct and fail-soft
  before the permission exists, and the runbook
  (docs/operations.md, "Auto-fix rollout") carries the steps
  and the empty numbers table. Also outstanding per the
  tickets: 407's live local-run acceptance (a Go PR whose
  `go test ./...` must exit 0 through `run_command` — the
  docker build + `--version` checks ran; the review-path
  exercise needs an OpenRouter key), and 413's
  sender-attribution check against a real GitHub synchronize
  event before the flag ships wide.

- **Landed (PR #380):** BOOP-370 → 382, the PR
  entity wave, plus its prerequisite BOOP-317 (the classifier's
  anchor-window fix credit, which 374 required). Entry point
  `c94244e`, one commit per ticket through `173fc0a`. The store
  tier (370–372) landed first as the wave requires; 373–378 are
  the receiver + runner tier (376 rides 374; the live PR smoke
  test 376's acceptance asks for is still outstanding); 379–382
  are the tenant UI on top. 379's Storybook-story item did not
  land — no Storybook exists in the workspace; the deviation is
  recorded in that commit. e2e/30-tenant.spec.ts coverage for
  380–382 landed with the wave (19 tests green against the mock
  receiver).

## Stack order

The stack reads bottom-up. Land the bottom ticket first; the
chain rewires on the next `git stk export`. The landed
tickets are marked `★`; the rest are open.

```
BOOP-200★ runners: LFS pull after checkout
BOOP-201★ runners: scope LFS pull to diff paths
BOOP-202★ runners: setup manifest reader (.boop/setup.yaml)
BOOP-203★ runners: toolchain image (Go, Python, Ruby, Java, Rust)
BOOP-210★ store: tenants + tenant_repos schema
BOOP-211★ store: tenant_memberships + dashboard_tokens schema
BOOP-212★ receiver: tenant lookup by installation_id + KMS envelope
BOOP-213★ receiver: per-Job dashboard token mint + verify
BOOP-214★ k8s: per-tenant repo Lease + PVC onboarding controller
BOOP-215★ runner: tenant PVC checkout path
BOOP-216★ receiver: serialize per-repo reviews via Lease (acquire on submit, release in reconciler)
BOOP-220★ k8s: RustFS StatefulSet + bucket + Object Lock
BOOP-221★ receiver: artifact upload + presign endpoints
BOOP-222★ runner: capture + upload artifacts per call
BOOP-230★ k8s: PriorityClass definitions
BOOP-231★ receiver: tier enforcement (priority + daily cap)
BOOP-240★ receiver: path-based webhook routing + IngressRoute controller
BOOP-241★ receiver: per-tenant GitHub App onboarding
BOOP-250★ receiver: GitHub OAuth user flow + session JWT
BOOP-251★ receiver: RBAC middleware on /api/tenants/*
BOOP-260★ pricing: Solo / Power Solo / Team / Enterprise tier ladder
BOOP-270★ store: tenant_config schema
BOOP-271★ store: review_feedback schema
BOOP-272★ store: tracked_prs schema
BOOP-273★ receiver: tenant config API endpoints
BOOP-274★ receiver: feedback + PRs + reports API endpoints
BOOP-275  receiver: admin metrics + audit + billing API endpoints
BOOP-276  api: OpenAPI spec for the tenant + admin surface
BOOP-277★ web: Next.js monorepo scaffold
BOOP-278★ ui: shared primitives
BOOP-279★ web-admin: SSO login + tenants list
BOOP-280★ web-tenant: GitHub OAuth + tenant home + runs list
BOOP-281★ web-tenant: run detail
BOOP-282★ web-tenant: settings (persona, models, lenses)
BOOP-283★ web-tenant: settings (budget, runner, setup, secrets)
BOOP-284★ web-tenant: settings (repos, members, audit)
BOOP-285★ web-tenant: reports + prs + billing
BOOP-286★ web-admin: tenant detail
BOOP-287★ web-admin: metrics + audit + billing + settings
BOOP-288★ receiver: remove old Go-rendered dashboard
BOOP-289★ cli: multi-tenancy refactor (OAuth + tenant + role-based commands)
BOOP-290★ store: Postgres migration (drop SQLite; Postgres in dev + prod)
BOOP-291★ store: personas table + three seeded personas + tenant addendum
BOOP-292★ store: skills table + dynamic registry + tier gating
```

Landed out-of-stack (audit-driven waves, outside the
implementation-plan chain):

```
BOOP-306–316★ runner: OpenRouter + audit-hardening wave (`4ffe6ff`)
```

Out-of-stack and landable as its own chain — the PR entity
wave (see "PR entity wave" for the design note):

```
BOOP-370→382  store+receiver+runner+web-tenant: the PR entity and the tenant UI on top of it (chain; 370 gates 371, 371 gates 372, 372 gates 373–382)
```

Out-of-stack and landable as its own chain — the operations-visibility
wave (see "Operations visibility wave" for the design note):

```
BOOP-383★→384★  receiver+web-admin: the global runs read surface (383 gates 384)
BOOP-385★→386★  store+receiver+runner: run stats — codegraph, repo size, diff shape (385 gates 386)
BOOP-387★→388★  runner+receiver: persisted run logs (387 gates 388)
BOOP-389★      receiver: live output for running runs (SSE pod-log stream)
BOOP-390★      web-admin: log viewer + live tail + usePolling (needs 384, 388, 389)
BOOP-391★→392★  receiver+web-admin: system health + real home + metrics deep-dives (391 gates 392)
BOOP-393★      receiver+web-admin: admin rerun control (needs 384 for the UI)
BOOP-394★      receiver+web-admin: run cancel (decisions settled: new status, cap-exempt)
BOOP-395★      receiver: gate the legacy dashboard GET surface (decision settled: gate them all; needs 383, 393)
```

Out-of-stack and landable as its own chain — the CodeGraph
capability wave (see "Future work" for the design note):

```
BOOP-357→361 runner: CodeGraph index + briefing + tool (chain; 357 gates 358, 358 gates 359/360/361)
BOOP-362      runner: history context via a deeper clone (independent)
```

Out-of-stack and landable as its own chain — the signup-gate
wave (see "Signup gate wave" below for the design note):

```
BOOP-363★     receiver: refuse reviews for an unresolved tenant (security; independent)
BOOP-364★     store: stop UpsertTenant from moving paused (363-independent; gates 365)
BOOP-365★     receiver: signup provisions a deactivated tenant (needs 363 + 364)
BOOP-366★     web-tenant: signup copy for the deactivated flow (needs 365)
BOOP-367★     web-site: trim the marketing page to a landing page (independent)
```

Out-of-stack and landable as its own chain — the auto-fix
wave (see "Auto-fix wave" below for the design note):

```
BOOP-407★     runners: writable per-language toolchain caches (independent)
BOOP-408★     runners: `auto_fix` flag + fix stage skeleton (independent)
BOOP-409★     runners: fixable-finding selection + diff bounds (independent)
BOOP-410★     runners: fixer tool-surface deny, read-only git (needs 408)
BOOP-411★     runners: fixer agent loop (needs 407 + 408 + 409 + 410)
BOOP-412★     runners: fix commit + push + fix summary (needs 411)
BOOP-413★     receiver: synchronize carve-out for the auto-fix push (needs 412)
BOOP-414      GitHub App: Contents read & write + dogfood rollout (needs 413; console + flag + dogfood are ops steps, docs landed)
```

## Future work

Not in the current stack. Listed so the design stays visible.

```
BOOP-300  CoW clone per review (replaces BOOP-216)
BOOP-301  prebuilt Ruby toolchain + image signing + SBOM
BOOP-302  multi-cluster rollout + per-cluster KMS
BOOP-303  templated TL;DR fallback for narrator failures
BOOP-304  build-time URL liveness check for toolchain pins
BOOP-335  receiver: mount the tenant BYOK OpenRouter key into the review Job (env becomes the pointer) so the plaintext env Value lands in etcd never again — closes the BOOP-283 review F6 follow-up. Rotation review is the mitigation until then.
BOOP-317  runner: prior-findings fix-credit via anchor-window comparison
BOOP-318  runner: seeded prior adjudications in expert prompts
BOOP-319  runner: refine merge re-gates findings + dedupes telemetry
BOOP-320  runner: challenge→refine loop stops on no-progress passes
BOOP-321  runner: Prometheus export dedupes series by label set
BOOP-322  runner: polisher stops after one no-improvement iteration (small drift)
BOOP-323  runner: consolidate sibling test-gap findings into one matrix finding
BOOP-324  runner: artifact diet (snippet scope, one manifest, walkthrough pointer)
BOOP-325  receiver: unify the /api/admin/ auth model + refresh the stale RBAC comments
BOOP-326  receiver: TenantRuns 400s on an unparseable ?limit
BOOP-327  runner: sibling tests for prompt_parts.ts + slots.ts
BOOP-328  receiver: /api/me/tenants serves live memberships, not the mint-time claim
BOOP-329  runner: enforce path+line at the lens + salvage what still misses
BOOP-330  runner: TL;DR severity claims derive from the findings ledger
BOOP-331  runner: route non-issue findings out of the posted stream
BOOP-332  runner: post what the 8-inline cap hides (Also flagged section)
BOOP-333  runner: pre-post summary lint (empty spans, orphan ids, husked prose)
BOOP-334  receiver: live delivery smoke for mode=github
BOOP-335  GitHub App: register the two static callback URLs
BOOP-336  receiver: one static tenant callback, slug carried in a cookie
BOOP-337  receiver: admin login over the GitHub OAuth flow
BOOP-338  docs: retire the OIDC + platform_admins seeding story
BOOP-339  ci: mirror the Docker Hub base images to ghcr (429 rate limit)
BOOP-341  runner: Decisions API (Jev) client — typed choice/noul/score, breaker, policy table, per-decision lens telemetry. Lands inert.
BOOP-342  runner: classify via the Decisions API — drops parseClassifyReply + both fuzzy matchers
BOOP-343  runner: validator verdicts via the Decisions API — one typed question per finding, prose reasons become probabilities
BOOP-344  runner: typed decisions behind prose stages — narrator confidence, severity backstop, unparsed-finding catch, kill-filter borderline
BOOP-345  runner: six new decisions (complexity→tier, bot-bump gate, secret guardrail, STE meaning drift, prior-findings credit, summary attribution), all default-off

BOOP-346  runner: offline harness + rubric for the retrospective analyzer
BOOP-347  runner+store: persist the prior-findings classification
BOOP-348  store+runner: persist the validator's per-finding reason
BOOP-349  store: retrospective schema (retrospectives, observations, themes)
BOOP-350  receiver: deterministic stratified retrospective sampler
BOOP-351  receiver: retrospective K8s Job builder
BOOP-352  runner: BOOP_RETRO_MODE=1 entry point
BOOP-353  store+receiver: accept retrospective results
BOOP-354  api+receiver+web-admin+cli: retrospective admin surface
BOOP-355  k8s: mount the retrospective rubric into the Job
BOOP-356  receiver: retrospective rollout, spend caps, ops runbook
BOOP-357  runners: pin + bake the CodeGraph binary (sha256, telemetry off, WAL capped)
BOOP-358  runners: index the base ref at tenant-repo onboarding
BOOP-359  runner: graph briefing block in expert + narrator prompts (flag-gated)
BOOP-360  runner: `code_graph` agent tool (CLI wrapper, not MCP)
BOOP-361  runner: graph-derived affected tests feed `<available-tests>`
BOOP-362  runner: history context via a deeper clone + `git_log` tool
BOOP-368  receiver+runner: a same-SHA re-review must not review an empty range (degraded summaries must not anchor the delta)
BOOP-369  receiver: telemetry ingestion rejects and fails silently (empty-model 400, unlogged lens_telemetry 500)
BOOP-426  receiver: admin resume returns before provisioning (async pass; needs an operator-visible failure surface — review of #377 O1)
BOOP-422  runner: a re-review can dispatch zero experts and post the zero-findings placeholder (review of #377 F1 follow-up run)
BOOP-423  artifacts: response artifacts capture prompt bytes; indexed objects missing from RUSTFS (presign-get NoSuchKey)
BOOP-424  runner: pod stdout loses everything before the summary stage (10-line kubectl logs; gates 422's root-cause)
BOOP-425  GitHub App: reactions permission missing — the comment-trigger 👀 ack 403s on every run
BOOP-407  runners: writable per-language toolchain caches (run_command prerequisite)
BOOP-408  runners: `auto_fix` flag + fix stage skeleton + budget slice
BOOP-409  runners: fixable-finding selection + diff bounds (pure, unit-tested)
BOOP-410  runners: fixer tool-surface deny (read-only git for the fixer)
BOOP-411  runners: fixer agent loop (auto-fixer.md; edit → run tests → iterate)
BOOP-412  runners: fix commit + push + fix-summary comment
BOOP-413  receiver: synchronize carve-out for the auto-fix push
BOOP-414  GitHub App: Contents read & write + auto_fix dogfood rollout
```

The recovery wave drafted as 368–374; it renumbers to
368/369/422–425 plus the fileless 370 as 426, because 371–374
collided with the landed PR-entity wave and 370 was taken. See the
numbering note under Conventions.

### Self-improving retrospective wave (BOOP-346 → BOOP-356)

Turns the manual process behind `docs/retros/` into a
background loop: a deterministic stratified sampler picks
completed review runs, a Job deep-dives each one's artifacts
for how effective the review was, and the result lands in
Postgres. Every observation is about **the Boop platform**,
never the reviewed repo — the retro gets no repo tools
(`tools.ts:381`), which is the mechanism behind that rule
rather than a prompt line.

Ordering is deliberate in three places:

- **346 lands first and alone.** It is the rubric, and the
  rubric is the product. Its exit criterion — ≥80% of
  observations carrying a concrete evidence pointer, zero
  proposing a change to the reviewed repo, cost measured
  and recorded — is the gate for whether the rest is worth
  building. No migration, no Job, no sampler.
- **347 + 348 before 349.** The prior-findings classification
  and `validatorReason` are the two effectiveness signals
  that exist in code and die before reaching disk. A
  retrospective without them can judge the pipeline and not
  the review.
- **350 lands last and disabled.** `RETRO_SAMPLER_INTERVAL=0`
  is a no-op, so the tables and the write path can sit in
  production with no producer. BOOP-356 carries the rollout
  order and the spend cap.

The 60/15/10/5/10 quota is the load-bearing design choice.
Only the `baseline` stratum supports a platform-wide claim;
`run_failed` runs are 5% of the sample and 100% failures.
BOOP-354 makes the admin API 400 rather than serve an
unweighted aggregate, and `population_claim_supported` is
true only for `baseline`.

**The rubric is unvalidated.** All eleven tickets are implemented and
tested, but BOOP-346's exit criterion — ≥80% of observations carrying a
concrete evidence pointer, zero proposing a change to the reviewed repo,
and cost measured and recorded — was never run, because the implementing
environment had no `OPENROUTER_API_KEY` and no `~/.boop/reviews/` corpus.
The harness and its `--rubric-only` exit-code gate are in place to close
it:

```sh
bun run retro:offline --repo higharc/product --out /tmp/obs.json
bun run retro:offline --rubric-only --out /tmp/obs.json   # exits non-zero on failure
```

Until that runs, treat BOOP-347 → 356 as built against an unvalidated
analyzer, and do not widen the sampler allowlist past the dogfood repo.
Two of the gate's checks are also explicitly *not* the mechanism: the
rubric text is, and a prose-scoped observation ("describe the change
rather than the diff") passes every mechanical check — a fact asserted by
a test in both BOOP-346 and BOOP-356 so nobody mistakes the gate for it.

**BOOP-317 should land before 347 ships.** Fix-credit
under-counts — a line-anchored in-place fix falls outside the
classifier's ±5 window (the b96692f run credited 0 fixed
while the commit fixed eight). 347 starts persisting that
signal; without 317, every retrospective over-reports "the
author ignored Boop."

The three gates this wave is built to make measurable, all
currently invisible in the data:

| Invisible today | Column after | Ticket |
|---|---|---|
| prior-findings fixed / still-open (local bundle only) | `prior_findings.status` | BOOP-347 |
| "validator confirmed this" vs "validator unavailable → confirmed" | `findings.validator_verdict` | BOOP-348 |
| kill-filter vs validator vs re-gate deaths, one free-text prefix | `findings.reject_stage` | BOOP-347 |

### CodeGraph capability wave (BOOP-357 → BOOP-362)

Gives Boop a persistent per-repo symbol graph
on the tenant PVC, so reviewers can answer "who calls this?" in one
step instead of spending the run's 25-step / 400k-token budget
guessing file paths. CodeGraph is MIT, arm64-native (matching the
arm64-only runner image), and indexes to SQLite. The shape is
deliberate: **index the base ref at onboarding** (358) so the
content a PR is reviewed against is attacker-independent, then
**sync to the PR head** in the review Job (359) so the briefing
reflects the change under review.

Cost is not the reason for that split — it was measured, not
assumed, and re-measured against the real v1.6.2 binary before
merge. A full `codegraph init` on this repo (495 files, 8,497
nodes, 22,869 edges, Go + TS + TSX) runs in **4.6 s** wall clock
(1.2 s of that is indexing; the rest is the CLI's own Node and
worker-pool startup) on an Apple Silicon laptop; a repeat index is
575 ms. The graph db is 31.5 MiB. The original ticket figures —
324 ms, 0.6 ms/file — were off by roughly 14x. The reason to
index at onboarding is structural instead: the review Job is
single-shot under a hard 30-minute
`activeDeadlineSeconds`, and per-repo work that is identical for
every PR until the base moves should not compete with the LLM
calls for that budget. The review path's new cost is a `sync`.

Three constraints drove the design and are load-bearing, not
incidental:

- **No MCP.** `codegraph serve --mcp` is stdio + a background
  daemon + a local socket + a per-project writer lock, all
  liability in a single-shot Job — and the pod's NetworkPolicy
  permits egress to `0.0.0.0/0:443`. The CLI emits the same
  payload and is one `execFile`, matching `run_command` /
  `read_file` / `git_diff` (360).
- **Telemetry off in the image.** CodeGraph phones home by
  default; the runner reads customer source. Baked as
  `CODEGRAPH_TELEMETRY=0` + `DO_NOT_TRACK=1` alongside the
  existing `RTK_TELEMETRY_DISABLED=1` (357).
- **Graph output is PR-controlled text.** `explore` returns
  verbatim source and docstrings — the same untrusted class as
  the diff, but arriving as *tool output*, which models weight
  more heavily than fenced prompt data. Labeled explicitly, and
  `.codegraph/` joins the `read_file` denylist (360).

357 must land first; 358 gates 359, 360, and 361; 359 gates 360.
Rollout for the whole wave rides the existing `code_graph`
feature flag, so the shadow-mode measurements land before any
tenant sees it. 362 is deliberately separate — history is a
clone-depth question, not a graph question, and folding it in
would block the wave on a PVC-budget measurement.

Known residual risk, documented rather than closed: a PR
controls its own `codegraph.json` and `.gitignore`, so it can
`exclude` files from the graph used to review itself. That is a
review-integrity attack (smaller blast radius), not RCE. BOOP-358's
base-ref indexing bounds it.

### PR entity wave (BOOP-370 → BOOP-382)

Promotes the PR from a webhook projection to a first-class
entity, then rebuilds the tenant UI on top of it. Origin: a
tenant design review of the console, which asked for a PR detail
view, findings that carry across runs, a real re-review action,
and tables that use the window they are given.

Numbered from 370 to stay visually separate from the CodeGraph
block (357–362), the same gap the retrospective wave took before
it.

```
BOOP-370  store:      tracked_prs -> prs, widened
BOOP-371  store:      pr_findings + pr_summaries (survive retention)
BOOP-372  store:      runs -> prs link (EnsurePR, composite FK)
BOOP-373  receiver:   PR detail endpoint + widened FetchPullRequest
BOOP-374  runner+store: classification drives pr_findings.state
BOOP-375  runner+store: structured summary artifact + pr_summaries
BOOP-376  receiver:   GraphQL resolveReviewThread
BOOP-377  receiver:   re-review an already-reviewed SHA
BOOP-378  receiver:   artifact download by artifact id
BOOP-379  ui:         tag primitive + filterable table + full width
BOOP-380  web-tenant: PR detail view
BOOP-381  web-tenant: home + runs list
BOOP-382  web-tenant: run detail tabs
```

The wave is a straight dependency chain: 370 → 371 → 372, then
373 reads both, and 374–382 all read what 371/372 create. Only
BOOP-376 needs 374 ahead of it; everything else can be reordered
within its tier.

Four design decisions in this wave are load-bearing and were
made deliberately rather than by default:

- **`tracked_prs` was promoted, not replaced.** It was already
  keyed by PR, already survived `PruneRuns` (which deletes only
  from `runs`), and nothing outside the receiver referenced it.
  A new table would have duplicated an entity that already worked.
- **The `runs` FK is added `NOT VALID` and never validated.** A
  composite FK defaults to `MATCH SIMPLE`, and `runs.tenant_id`
  is NULL for legacy single-tenant installs
  (`handler.go:1985-1990`) — so validation would pass on exactly
  the rows it cannot check. An unvalidated FK still enforces every
  new insert, which is the whole requirement, with no long
  migration transaction and no operational prerequisite. The legacy
  tail is covered by a repair pass in the retention tick.
- **No FK from `findings` to `prs`.** `findings` already reaches
  the PR through `run_id`; a third path to the same fact needs its
  own backfill on a bulk-written table. `pr_findings` is the
  PR-scoped link.
- **No FK on `pr_findings.*_run_id`.** Same reason
  `prior_findings.finding_id` has none
  (`store/prior_findings.go:11-14`): retention prunes runs, and an
  FK turns a routine prune into a write failure.

**370 → 372 touch the webhook run-insert path** and should land
and merge before anything else in the wave. There are three
run-insert sites, not one: `UpsertRun` (`handler.go:1992`),
`CreateRerun` (`store/runs.go:308`, which bypasses
`claimJobSlot` by design), and the smoke round-trip
(`main.go:1238`, which has no PR row and is the canary).

**BOOP-317 is a prerequisite of 374, not part of this wave.** The
classifier fix already has its own ticket. 374 keeps a stricter
bar than the retrospective path: a window-diff "fixed" verdict is
fine for a retro rubric and not fine for auto-resolving a finding
on a customer's PR, so only a `fixed` verdict resolves state and
`not-verifiable` never does.

GraphQL thread resolution (376) needed no App permission change —
`docs/deployment.md` already grants `Pull requests: read &
write`. It is the receiver's first GraphQL caller.

BOOP-305 covers runner LLM-call retries — classifier
empty-text and expert-failure fallbacks; from the 2026-09-04
review-all audit.

BOOP-306 → 311 (2026-09-09 OpenRouter SDK audit) and BOOP-312 →
316 (same audit + the higharc/canon#1 run reviews) have landed —
see the BOOP-306 → 316 wave in the status section (`4ffe6ff`).
Suggested order at audit time was 306 → 307 → 310 → 308 → 309 →
311; 306/307 fix telemetry accuracy and retry correctness, the
rest adopt SDK built-ins over hand-rolled code.

BOOP-317/318 come from the 2026-09-16 multi-run metadata audit of
qubitquilt/boop#233 (the runs.jsonl chain `00917bf → b96692f`).
The b96692f run proved the local prior-findings seeder works (17
findings classified in one mechanical pass, zero LLM cost) but
also measured its two blind spots: the classifier credited 0
fixed despite the commit fixing eight prior findings (in-place
fixes are invisible to a line-anchor check — 317), and the
experts re-walked ground the ledger already recorded as verified
because only the narrator sees the seeded triage (318).

BOOP-319 → 324 come from the 2026-09-17 retro of the
higharc/canon#5 review run (`059ba278`, sha `5f2c25d`, 2m07s,
$0.044). The run's artifacts caught two real bugs and four waste
patterns: the meta-review refine merge re-admitted a
kill-filter-rejected finding and duplicated telemetry rows
(319), the validator loop spent pass 2 re-revising the same
finding and the re-pass did zero fresh work (320), the Prometheus
export carried duplicate series (321), the polisher burned its
small-drift cap shipping the draft unchanged (322), one test-gap
theme shipped as three sibling findings (323), and the artifact
carried 129 files including fixtures/ticket-doc snippets, two
manifests, and the walkthrough in triplicate (324). Land 319
first — 320/321 build on its merge fix.

BOOP-325 → 328 come from the 2026-09-17 Boop review of
qubitquilt/boop#233 (the docs sync at `410c0e9`; the review's
blocking doc finding and five follow-ups were fixed in
`96d26ac`). The remaining items are code, not docs: the
`/api/admin/` prefix carries two auth models and two comments
still call the landed RBAC gate "the future" (325), TenantRuns
silently drops an unparseable `?limit` while `?from`/`?to` 400
(326), `prompt_parts.ts` and `slots.ts` have no sibling tests so
the runner's coverage claim needed a gap clause (327), and
`/api/me/tenants` serves the mint-time `tenants[]` claim — the
same snapshot `RequireTenantRole` deliberately distrusts — so
the BOOP-280b switcher cannot see the caller's other tenants
(328; the review raised this but format-rejected it — the
substance verifies against `session.go`'s `MeTenants`).

BOOP-329 → 334 come from the 2026-09-17 retro of the last ten
review runs across higharc/product, higharc/canon, and
qubitquilt/boop (bundles under `~/.boop/reviews/`, head shas
`10ffe7f4` → `e7a4e3f`, 20:56–22:34 UTC; 118 findings emitted,
84 kept, 34 rejected — 31 of them `no path:line`). The runner
tickets close the gaps the reconciler deliberately leaves:
329 front-runs the anchor gate so substantive findings stop
dying on format (the /api/me/tenants one is BOOP-328), 330 pins
the TL;DR's severity claims to the ledger (canon#5's `e7a4e3f`
claimed two blockings; the ledger had one and hid the second),
331 stops verified non-issues from consuming inline slots
(boop#233's `96d26ac` posted two), 333 lints the empty code
spans and orphan ids both glm-5.3-flash runs shipped (the eight
glm-5.3 runs in the window were clean), and 332 posts what the
8-inline cap hides (product#23929's `10ffe7f4`: 13 posted, 5
invisible on GitHub). 334 exercises the `mode=github` delivery
path end to end — every audited run was local-recorder, so the
live posting path has not been exercised since the reconciler
and artifacts block landed. Suggested order: 331 → 330 → 333 →
332 → 329 → 334.

BOOP-368/369 come from the 2026-10-11 recovery of the
qubitquilt/boop#377 review run (job
`boop-qubitquilt-boop-377-d50aaf0`, head `d50aaf0`, three runs).
Run 1's expert dispatch died on a transient OpenRouter fetch
failure but still posted a degraded summary carrying the head
marker; run 2's same-SHA re-trigger then anchored on it and
reviewed the empty range `d50aaf0...d50aaf0`, posting a
medium-confidence "no issues flagged" over content nobody had
reviewed — a false all-clear, which is why 368 disqualifies
same-SHA and degraded summaries from anchoring the delta.
Recovery required deleting the Job *and* the stale summary
comment before re-triggering (deleting only the Job reproduces
the empty range — worth knowing until 368 lands). The same
recovery exposed 369: the degraded run's telemetry POST 400'd
on the empty `model` its failed calls produced, the healthy
run's lens_telemetry POST 500'd twice with no receiver-side
log line at all, and all three runs left the run detail's
telemetry/lenses tabs empty.

The evening batch of the same incident (runs
`6af6b03` 14:37 and `67cf383` 14:48 UTC, the follow-up commits
pushed in response to review #1) produced the second wave,
422–425 (drafted as 371–374; renumbered against the numbered
block — see Conventions): the `67cf383` re-review dispatched
**zero experts** and posted the zero-findings placeholder with a
degraded-classifier medium cap over a real delta (422); the
artifact trail turned out to record prompt bytes under the
response kind and index objects RUSTFS cannot serve (423);
`kubectl logs` on both 14:xx pods holds only the 10-line
post-summary tail, hiding every sub-stage (424 — the reason
422's mechanism is still open; land 424 first); and both
comment triggers 403'd the 👀 ack because the App lacks the
reactions permission (425). 369's evidence also firmed up:
the lens_telemetry 500 is now pinned to a duplicate
`(run_id, lens)` insert — the receiver logged SQLSTATE 23505
on `lens_telemetry_run_id_lens_key` for `decisions:verdict`
at 13:39:47 — and the empty-model 400 reproduced on the
`67cf383` run, whose aggregate carried `model: ""` while its
orchestrator lens row named `z-ai/glm-5.3-flash` (the
placeholder's empty telemetry is the producer; backfill the
grouping from lens rows). One non-actionable observation
filed here so it is not re-chased: the `synchronize` webhook
for the `67cf383` push never reached the receiver (no trace
in its logs — every verified delivery logs something), a
GitHub-side delivery loss; manual redelivery is the operator
action.

### CI wave (BOOP-396 → BOOP-406)

Eleven tickets from a measurement audit of CI on 2026-10-12. Not a
proposal — the numbers are in
[CI-AUDIT-2026-10-12.md](./CI-AUDIT-2026-10-12.md) and every one of
them was read from the Actions API or from the live cluster.

**The finding that reorders everything: 84% of self-hosted CI
wall-clock is spent queued, not building.** Across 45 jobs from the
last 32 build runs, the median queue wait is 850s against a median
runtime of 161s. Nine hours idle against 1.7 hours working. The
cause is one line — `maxRunners: 3` on a six-node, 52-core cluster
sitting at 4% to 56% CPU. The in-cluster runner is roughly five
times faster per job than the hosted one. It is starving, not
slow.

That reframes the obvious speed work. The builder's 33-second
per-job setup and the cache churn are real, but neither is the
constraint. Queueing is.

**Four waves, and two of them are independent of each other.**

- **A (396, 397) — capacity and scheduling.** Raise the ceiling,
  bound the runner pods, stop queueing superseded builds, stop
  reinstalling Chromium's libraries 25 seconds at a time. Highest
  value per hour in the set.
- **B (398, 399, 400, 401) — correctness.** One-line regression
  fixes and one real gap: `pnpm lint` and `pnpm test` have never
  run in CI, so the unit tests in `web-admin`, `web-tenant` and
  `api-client` have never executed there. A broken unit test ships
  today.
- **C (402 → 405) — build infrastructure.** A persistent,
  resource-bounded BuildKit daemon; a registry cache backend;
  base-image routing; and retiring `prune-action-cache` once the
  cache has actually drained rather than when the ticket lands.
- **D (406) — Turborepo.** A remote cache on the existing rustfs.

**Two findings worth stating separately, because they are not
speed problems.**

`prune-action-cache` is good work that has run out of road. The
repository Actions cache grew to 2.3 GiB a day and the prune job
frees at most 40% a night. It crossed GitHub's 10 GB cap on
2026-10-11 (10.34 GiB observed) and freed 0.00 GiB on 10-12. Its
deduplication rule is correct and cannot win, because
`apt-get update` in a non-reproducible stage re-keys the chain ID
and the duplicates return every rebuild. 405 removes the job; its
reasoning moves onto the Dockerfile where it stays readable.

398 is a **regression against a landed ticket's own acceptance
test**. BOOP-339 moved every Docker Hub base image to
`mirror.gcr.io` after the anonymous quota killed two jobs, and
wrote a grep as its acceptance criterion. That grep returns
exactly one hit today:

```
apps/runner/Dockerfile:150:FROM ubuntu:24.04 AS codegraph
```

The codegraph stage arrived later with BOOP-357 and reintroduced
the failure BOOP-339 closed. The test already catches it; nobody
re-ran it.

**Why the order is what it is.** Waves A and B are independent and
can run in parallel. Wave C follows A rather than preceding it,
because raising `maxRunners` while the builder is an unbounded
per-job pod multiplies exactly the problem wave C fixes. Wave D is
last because a Turborepo remote cache has nothing to accelerate
until BOOP-399 puts the workspace checks in CI — the ticket itself
says so, and the honest reason to sequence it last is better than
shipping a cache nobody queries.

**Three of the eleven land in `homelab-infra`**, not this repo, and
one (403) touches both. The cluster-wiring commits and the workflow
commits are separate repos by the rule in this repo's AGENTS.md;
never one commit touching both.

**Numbering.** This wave was drafted as BOOP-375 → BOOP-385, then
renumbered +8 when `main` landed the PR entity wave through
BOOP-382 mid-review, and renumbered again +13 to BOOP-396 →
BOOP-406 when `main` landed the operations-visibility wave through
BOOP-395 while this wave was still open. Same call as every wave
before it (`eda9332`): main's numbering is landed, so the open
branch moves.

**Implemented (this branch, stack #390, PRs #384 → #389):** the
audit document and the ticket drafts ride the bottom PR (#384);
then the correctness tier in commit order — 398's mirror
restoration (#385), 401's Ruby source drop (#386), 400's inert
build-arg removal (#387), 399's workspace checks gate (#388) —
with 396's `docs/deployment.md` runner-sizing note on top (#389).
Note the PR/ticket numbering is offset, not aligned: PR #386
carries BOOP-401, PR #388 carries BOOP-399. 396's manifest half
(`maxRunners: 8` + runner requests/limits on both scale sets)
lives in `homelab-infra` on `ci/boop-383-runner-ceiling`, per the
two-repo rule. Not started: 397 (concurrency groups + the
Playwright apt cache). Untouched by design: 402–406 — each
carries a real decision (402's RBAC prerequisite, whether 403 is
wanted at all, 405's three-clean-days measurement gate, 406's
dependency on 399 landing). Outstanding from 399's acceptance:
marking `checks` a required status check is a repo-settings
change, and the deliberately-broken-lint verification needs a web
PR after merge.

**Implemented (this branch, same stack):** 402 and 403, the build
infrastructure tier. 402 is the persistent, resource-bounded
`buildkitd` — a StatefulSet with a 20Gi content store, digest-pinned
`buildx-stable-1`, a NetworkPolicy admitting only `arc-runners`, and
the `persistentvolumeclaims` RBAC the ticket named as the blocking
gap — in `homelab-infra` (`ci/boop-389-390-build-cache`), plus the
five workflows' switch to the remote driver. 403 is the `registry:2`
cache backend (40Gi PVC, `delete: enabled`, single replica with an
explicit degrade-to-cold contract), plus the workflows' cache switch
off the GHA backend, which measured 10.74 GB / 340 entries on
10-12 — over the cap. Two deviations, recorded: the builder PVC uses
`local-path` with Delete reclaim instead of the ticket's Retain
criterion (local-path offers no Retain; the store is disposable),
and the registry's retention is the manual offline-GC runbook per
the ticket's own non-goal against hand-rolling it. Still gated: 404
(base-image mirrors — the `buildkitd.toml` placeholder is in), 405
(three clean cache-usage days *after* 403 lands), 406 (needs 399
merged).

### Signup gate wave (BOOP-363 → BOOP-367)

Replaces the BOOP-BETA-1 closed-beta allowlist with the pause
flag, and trims the marketing page to match what the product
actually is: one tenant, closed beta, operator-approved signups.

**Two findings from reviewing the gate, both of which outlive
this wave.** The allowlist was doing less work than it read as
doing — `signupClosedFor` is consulted only on
`installation.created` (`installation.go:557`, one call site),
so it gated *tenant provisioning* and never the review path.
An install it rejected produced no tenant row, which means
`resolveTenantForJob` returned `("", "")`, which means
`tenantDailyCapSnapshot` returned `(0, 0)`, which means no
daily cap, which means the Job ran on the **platform**
OpenRouter key with `runs.tenant_id` empty. Strangers who
installed got working, unmetered, unattributed reviews; 363 is
that fix and it ships first and alone.

`KeepLegacyWebhookSecret` is a flag that does not work. It is
read into `Config` and consulted by a boot log line, and by
nothing else — the legacy fallback at `handler.go:713` gates on
`h.cfg.WebhookSecret == ""` instead, and `WEBHOOK_SECRET` is
populated, so the fallback is live in production while the log
reports it disabled. Its documented semantics are also
inverted relative to the name. 363 wires it.

**Why `paused` and not a status column.** `tenants` has no
lifecycle column — the only state-ish fields are `paused` and
`offboarded_at`, and every status decision is duplicated in Go
across six call sites. Adding `status` would be the principled
fix and the larger diff. `paused` is already the primitive:
`PauseTenant`, the audited `pause`/`resume` endpoints, and the
`pausedReason` short-circuit all exist and already gate the
pipeline before `claimJobSlot`. A deactivated tenant is a
paused tenant that arrived paused. The allowlist was a second
answer to a question `paused` already answered, which is why
deleting it is a simplification.

**Why 364 is a prerequisite, not a follow-up.**
`UpsertTenant`'s conflict clause writes `paused =
excluded.paused` with no guard — unlike the four credential
columns, which carry `COALESCE` and a comment explaining why
an unguarded rewrite breaks them. `onboardTenantFromInstallation`
never sets the field, so every `installation.updated` rewrites
it to `0`. GitHub sends that whenever someone re-visits the
install screen, so without 364 a tenant activated on Monday
deactivates itself on Tuesday, silently, with no audit row.
The same unguarded write means the bug is already live for any
tenant an operator pauses today, independent of this wave —
which is why 364 stands as its own ticket rather than folding
into 365.

**Provisioning moved to activation.** `OnboardTenantRepo`
creates a PVC, a Lease, and a cloning init Job per repo. Under
the allowlist that cost was never paid for a rejected install,
because there was no tenant. Once every install provisions a
row, a stranger on a 40-repo org would provision 40 PVCs before
anyone looked. The tenant and `tenant_repos` rows carry the
repo list, so activation never re-asks GitHub — 365 keeps the
rows and skips the loop, and `resume` runs it.

**Suggested order:** 363 → 364 → 365 → 366, then 367
independently. 366 and 367 state the same expectation on two
surfaces ("install, we review, we email"); they are separate
commits and must agree.

### Operations visibility wave (BOOP-383 → BOOP-395)

Gives the platform admin a global, session-gated window over every
run: a cross-tenant runs list, a run-detail page with the stage
waterfall and per-lens spend, persisted logs, a live tail for
running Jobs, codegraph + repo-size telemetry, a system-health
page, and the rerun/cancel controls. Numbered from 383 to stay
visually separate from the PR entity block (370–382), the same gap
pattern as the waves before it.

The wave exists because BOOP-288 removed the Go dashboard and its
read surface went with it. What survived is write-heavy and
read-poor: the store keeps `run_stages` (receiver-stamped
waterfall, `meta` blobs), `lens_telemetry`, `last_heartbeat_at`,
and `ListStuckRuns` — but **no GET endpoint has exposed stages,
heartbeats, or lens rows since the dashboard died** (`stages.go:78`
still cites a waterfall that no longer exists). Meanwhile the five
legacy GET routes (`/api/runs`, `/api/runs/{id}`, `/api/stats`,
`/api/installations`, `/api/reviews`) kept the *old* auth model —
none — and web-admin's same-origin `/api/*` proxy forwards them
straight through, so cross-tenant run data is readable
unauthenticated from the admin origin today. The wave builds the
gated replacements first (383) and gates the legacy surface last
(395), so no caller is stranded in between.

Four facts from the code shape the tickets:

- **Production runs have no persisted log.** The runner accumulates
  every log line into `runLog` (`index.ts:93-121`) but uploads the
  `run.jsonl` artifact in local mode only (`types.ts:314-322`;
  "the log already streams to stdout where kubectl logs picks it
  up" — and the pod is GC'd minutes later). 387 closes that; the
  per-stage stream sinks (BOOP-315) stay local-mode deliberately
  (`workflow.ts:1046`).
- **The codegraph numbers exist and die.** `CodeGraphStatus` and
  `CodeGraphIndexResult` (`codegraph.ts:101-144`) are computed every
  run and logged, never persisted. 385/386 give them a table and a
  POST instead of another artifact (BOOP-324's diet cuts the other
  way).
- **Live streaming needs a timeout exemption.** The receiver's
  `http.Server.WriteTimeout` is 30s (`main.go:841`); a follow-mode
  log stream will be killed by it unless the route opts out
  explicitly. 389 owns that mechanism and picks SSE over polling
  for the same reason BOOP-350 picked a deterministic sampler:
  the failure mode of the alternative is silent.
- **web-admin has no live primitives at all.** No SSE, no
  `EventSource`, no interval hook — `useApiData` is fetch-on-mount.
  390 ports the repo's one proven polling pattern (web-tenant's
  self-scheduling tick with deadline + backoff + abort,
  `signup/done/page.tsx:107-134`) into `usePolling`.

Ordering:

- **383 first and alone.** It is the read surface every admin UI
  ticket stands on, and it lands while the legacy GETs still work,
  so nothing breaks when 395 flips the gate.
- **385 → 386 before 391's aggregates** — the analysis-conditions
  section of the health endpoint reads `run_stats`, and the
  endpoint is written NULL-tolerant so it can land either order.
- **387 → 388 before 390's artifact path**; 389 is independent of
  both and 390 needs all three.
- **393 before 395** — the rerun cutover inside 395 assumes the
  session-gated route exists to migrate the CLI onto.

Two tickets are decision-gated, per the rule that posture changes
are settled before the code: **394** (does `canceled` become a
fifth run status, and does a canceled run count against the
BOOP-231 daily cap?) and **395** (gating endpoints that have been
open is a security-posture change by definition — the ticket's
caller sweep exists so the gate lands with zero stranded callers).
### Auto-fix wave (BOOP-407 → BOOP-414)

Turns the review's last mile into a bounded fix-and-commit
pass. A new tenant feature flag, `auto_fix`, gates a new
macro stage after the inline comments post: the eligible
mechanical findings go to one tool-using agent that edits
the working tree, runs the repo's own test suite through
`run_command`, iterates on failures inside a named budget
slice, and — if the diff fits the bounds — the runner (not
the agent) commits once as `BoopPr[bot]`, pushes to the PR's
head branch, and posts a fix-summary comment. The receiver
then treats the bot's push as a re-review trigger. One
chain, one automatic fix: review → fix → re-review, where
the re-review's delta is exactly the fix diff. Numbered from
407: drafted as 385 to keep the two-slot gap after the PR entity
block, moved +11 to 396 when main landed the operations-visibility
wave through 395 while this branch was open, and +11 again to 407
when main landed the CI wave through 406 — the same call every
open wave before it made (`eda9332`).

**The product contract flips, deliberately.** product.md's
"What Boop will not do" says the author writes the patch.
The four decisions behind this wave were settled with the
maintainer before any code (2026-10-11): the trigger is
automatic-after-review behind the tenant flag, not an
`@BoopPr fix` command (the command stays a possible later
addition); the scope is confident/mechanical findings only —
Optional tier always, Blocking only when the fix is
mechanical, Follow-up never, because auto-committing a
wrong "fix" to someone's branch is the trust risk; the
surface is one commit plus one summary comment; and the fix
commit triggers an automatic re-review rather than stopping
at the comment.

**The flag path needs no receiver code.** feature_flags keys
are free-form strings by design (BOOP-287):
`resolveFeatureFlagsForSubmit` → `BOOP_FEATURE_FLAGS_JSON` →
`ctx.featureFlags` already delivers any new key, and the
first row is one PUT to
`/api/admin/settings/flags/{tenant}/{flagKey}` — the
BOOP-287e page toggles existing rows and has no add form, so
a create input is an optional follow-up, not a dependency.

**407 lands first and alone, and it is not really about the
fixer.** The BOOP-203 toolchains put go / cargo / python /
java on the review pod's PATH for `run_command`, but
`GOCACHE` / `GOPATH` / `CARGO_HOME` point into
`/opt/toolchains/*/cache` — on a rootfs that is read-only at
runtime, and the tenant PVC mounts only at /work — so the
first build-cache write fails, flag or no flag. The fix
moves the per-language cache homes (go, cargo, pip, npm)
onto the tenant PVC under `/work/.boop-cache/` and adds a
size cap + prune pass: a Solo PVC is 1 GiB shared with the
working tree, the LFS cache and CodeGraph's index, so
unbounded caches are not ours to risk. Documented v1 limits:
the image has no compiler, so native-extension installs
fail, and no Ruby binary (BOOP-301).

**The budget is a named slice, not a bigger global number.**
`BOOP_AUTOFIX_DEADLINE_MS` (default ~20 min) and
`BOOP_AUTOFIX_MAX_ITERATIONS` (default ~4) bound the edit →
run → read-failures loop; the per-command timeout stays
`run_command`'s own cap. The runner logs the worst-case
arithmetic at boot — review (≤25 min) + fixer slice + ~5 min
of posting must fit the tenant's `active_deadline_seconds`
(already tenant-tunable via `runner_resources`) — the same
boot-log pattern the STE polisher budget uses. The deadline
is not the whole cost: **the repo Lease is held for the
Job's entire duration** (the `leaseDurationSeconds` TTL does
not clear it; the terminal-Job reconciler does), so a fixer
Job plus its auto re-review serializes every other PR in
that repo behind it, and the webhook's Lease acquire is
bounded (~8s → 500 + GitHub retry). The runbook carries
that sentence; the rollout ticket watches for it.

**Sandbox: the existing pod, gaps fixed. The devpod idea was
considered and declined for v1.** The review pod already
carries the posture a sandbox needs (non-root uid 1000,
read-only rootfs, dropped capabilities, seccomp,
default-deny NetworkPolicy) and already runs LLM-directed
commands (`run_command`) with the BOOP-203 toolchains on
PATH. A dedicated sandbox pod or per-repo image build buys
isolation or a perfect devex at the cost of new K8s objects
the receiver must create and clean, a node pool in
homelab-infra, minutes-per-run builds, and a registry-push
supply-chain surface grown from tenant repos; an
off-cluster devpod moves tenant source across the data
boundary. v1 reuses the pod, fixes the caches, and documents
the limits.

**The denylist is load-bearing, and the wave treats it that
way.** The fixer picks its own test command through
free-form `run_command` — the declared-command alternative
(tenant config names the one verification command) was
considered and declined for devex — which makes tools.ts's
token denylist the wall for the riskiest execution in the
system. 410 therefore lands before the agent ever gets
tools: inside the fixer stage the git surface is read-only
plumbing (status, diff, log, show, rev-parse); every
mutating subcommand (commit, push, pull, fetch, merge,
rebase, reset, checkout, clean, config, remote, …) is
denied, and the commit + push happen in the runner, outside
the tool, in exactly one place. The residual risk is stated
rather than hidden: untrusted test output steers an
auto-commit to a customer branch. The bounds (file/line
caps, path denylist, one commit, no force-push, the commit
itself as the audit record) reduce that; they do not
eliminate it.

**Depth-of-one is the loop bound, and it lives in the
runner.** Before the fix pass, the runner reads the head
commit's message; if it carries the `Auto-fix: boop`
trailer, the pass skips. The re-review of a fix commit can
post findings but cannot commit again, and any human push
resets the chain because the head is no longer a fix
commit. The receiver's carve-out (413) only opens the door;
this check is what stops the spin.

**413 is the wave's one webhook-contract change.**
`synchronize` has been acked-and-ignored since the
beginning. The carve-out fires only when the push is
bot-authored (sender login == bot login, with the commit's
committer as the fallback check) AND the head commit carries
the trailer — the message is fetched with the installation
token before any Job is submitted. Everything downstream is
existing machinery: the new SHA gets its own dedupe slot,
the Lease serializes the re-review behind the finishing fix
Job, and the re-review's prior-findings classification sees
the fix (BOOP-347 machinery). One detail in 412 is
load-bearing because of this: the fix-summary comment uses a
header that does not match the summary-comment pattern and
carries no `boop-head-sha` marker, so the auto re-review's
`PR_PREVIOUS_HEAD_SHA` resolves to the original review's
sha and the re-review's delta is exactly the fix diff.

**Contents: read & write is an external prerequisite with a
security surface.** The App is Contents: read today
(docs/deployment.md). Write expands what a prompt injection
can do from read-the-repo to push-to-the-branch; the
mitigations are the bounds, the single commit, the tool
deny, and the commit being the audit record. Until 414's
console change lands on a tenant's App, 412's fail-soft path
(push 414 → log + skip comment; the review never fails) is
the only behavior — which is why 412 can land before 414.

**BOOP-317 should land before the dogfood.** The auto
re-review's prior-findings classification compares against
the previous head, and an in-place fix falls outside the
classifier's ±5 window — 317's exact bug. Without it, every
auto re-review over-reports "the author ignored Boop" for
findings Boop itself just fixed, and the dogfood numbers
mislead.

Resolving the fixed findings' threads rides the PR entity
wave (BOOP-376), not this one. No new status emoji in v1 —
the fix summary is its own comment; the status timeline
keeps its existing stages.

Each ticket is its own file:

- [BOOP-407](BOOP-407-toolchain-caches.md) — runners: writable
  per-language toolchain caches
- [BOOP-408](BOOP-408-auto-fix-flag-stage.md) — runners:
  `auto_fix` flag + fix stage skeleton + budget slice
- [BOOP-409](BOOP-409-fix-selection-bounds.md) — runners:
  fixable-finding selection + diff bounds
- [BOOP-410](BOOP-410-fixer-tool-deny.md) — runners: fixer
  tool-surface deny (read-only git)
- [BOOP-411](BOOP-411-fixer-agent-loop.md) — runners: fixer
  agent loop (`auto-fixer.md`; edit → run tests → iterate)
- [BOOP-412](BOOP-412-fix-commit-push.md) — runners: fix
  commit + push + fix-summary comment
- [BOOP-413](BOOP-413-auto-fix-sync-carveout.md) — receiver:
  synchronize carve-out for the auto-fix push
- [BOOP-414](BOOP-414-contents-write-rollout.md) — GitHub
  App: Contents read & write + dogfood rollout

**Suggested order:** 407 (any time; it repairs a live gap) →
408 → 409 → 410 → 411 → 412 → 413 → 414. 407/408/409 are
mutually independent; 410 needs 408; 411 needs all four
predecessors; 413 needs 412's trailer; 414 needs 413.

Out-of-stack and landable as its own chain — the CI throughput
and cache wave (see "CI wave" above for the measurements and the
wave design). Measured 2026-10-12; every figure comes from the
GitHub Actions API or from `kubectl get` on `pugquilt`.

```
BOOP-396      ci: raise the ARC runner ceiling + bound the runner pods (homelab-infra)
BOOP-397      ci: concurrency groups + cache the Playwright apt layer
BOOP-398      ci: restore mirror.gcr.io on the codegraph stage (BOOP-339 regression)
BOOP-399      ci: run workspace lint, typecheck and unit tests
BOOP-400      ci: drop the inert BUILDKIT_INLINE_CACHE build-arg
BOOP-401      runner: drop the unusable Ruby source tarball
BOOP-402      infra: persistent, resource-bounded BuildKit builder (homelab-infra)
BOOP-403      infra: in-cluster registry as the BuildKit cache backend (homelab-infra)
BOOP-404      ci: route BuildKit base-image pulls through the registry
BOOP-405      ci: retire prune-action-cache (needs 390 verified, not just landed)
BOOP-406      infra: self-hosted Turborepo remote cache on rustfs (homelab-infra)
```

Found in the 2026-10-12 dogfood of the auto-fix wave (PR #396's
re-review), both artifact-side and small:

```
BOOP-415      web-tenant: mint presigned download URLs at click time (blob downloads; the presign-expiry dogfood failure)
BOOP-416      receiver: a same-SHA re-run must not clobber the prior run's objects (run-scoped keys; one product call first)
```

The full analysis, the per-workflow step timings, and the
Actions-cache usage timeline are in
[CI-AUDIT-2026-10-12.md](./CI-AUDIT-2026-10-12.md).

## Conventions

- One commit per ticket. Sub-tickets describe sub-tasks; land
  them as fixup commits before exporting the stack.
- Title prefix matches the package: `runners:`, `store:`,
  `receiver:`, `k8s:`, `web-admin:`, `web-tenant:`, `ui:`,
  `api:`, `pricing:`, `cli:`. Keeps `git log` greppable.
- "Exit criterion" names the smoke test that gates merge.
- "Depends on" lists the tickets that must land first.
- Stack slot numbering: 01 = bottom, increases upward. The
  core stack ends at BOOP-292; future tickets sit at 300+
  to stay visually separate from the work that ships.
  Audit-driven 300+ tickets land out-of-stack when ready
  (306→316 landed; the rest are still future).

### Numbering — open waves claim a block first

Number allocation is what the 2026-10-12 collision came from: two
waves drafted the same numbers because each was written against a
different `main`. The rule is unchanged — landed numbering wins and
the open branch moves — but an open wave now **claims its block in
this section before it drafts**, so a parallel branch can see the
claim.

- **Landed / owned through BOOP-416** (the auto-fix wave 407–414,
  the artifacts tickets 415–416) **plus BOOP-421**.
- **Claimed: BOOP-422–440** by the withheld 2026-10-12 audit / docs
  wave — the audit log, the recovery-wave renumber, and the status
  backfill. Release the block if that wave is dropped. Intended
  layout: recovery wave 422–425, the fileless recovery-370 draft
  426, audit-wave tickets 427–434.
- New open waves take the next free number above the claims and add
  a line here in the same commit that drafts them.

Known open defect this block exists to fix: `BOOP-371`–`374` each
name two tickets on `main` — the landed PR-entity wave and the
2026-10-11 recovery wave. The recovery wave renumbers into the
claimed block when the audit branch lands.

## Stack complete (BOOP-292, terminal)

BOOP-200 → BOOP-292 is LANDED: the multi-tenant
implementation stack is complete. The runner is
production-grade (tokens, leases, artifacts, priority
tiers), the platform serves outside users (per-tenant
routing, App onboarding, OAuth/RBAC, pricing), the Next.js
UIs replaced the Go dashboard, the CLI runs on session
auth, the store is Postgres, and personas + skill ceilings
turn the pricing ladder into a feature. Post-stack work
(the `/webhook/legacy` cutover, BOOP-241e) and the
audit-driven 300+ wave continue out-of-stack.

## Phases (cross-reference)

The phases from the implementation plan map to ticket ranges:

- Phase 0 — LFS fix: 200, 201
- Phase 1 — Runner setup + tenant PVC: 202, 203, 210, 214, 215, 216
- Phase 2 — Token split + tenant lookup: 211, 212, 213
- Phase 3 — RustFS + artifacts: 220, 221, 222
- Phase 4 — PriorityClass + tier enforcement: 230, 231
- Phase 5 — Per-tenant routing + App onboarding: 240, 241
- Phase 6 — OAuth + RBAC: 250, 251
- Phase 7 — Pricing: 260
- Phase 8 — UI data: 270, 271, 272
- Phase 9 — UI API surface: 273, 274, 275, 276
- Phase 10 — UI scaffold + primitives: 277, 278
- Phase 11 — Admin UI: 279, 286, 287
- Phase 12 — Tenant UI: 280, 281, 282, 283, 284, 285
- Phase 13 — Remove old dashboard: 288
- Phase 14 — CLI multi-tenancy: 289
- Phase 15 — Postgres everywhere: 290
- Phase 16 — Personas + addendum: 291
- Phase 17 — Experts + tier gating: 292

## Cohesion notes

Tickets form seven overlapping waves:

1. **Runner core (landed)** (200-203) — make the existing
   runner production-grade before adding tenants.
2. **Tenant foundation (landed)** (210-216) — schema + token split + per-
   tenant PVC + Lease serialization. Replaces the shared
   `RUNNER_TOKEN` and the per-Job scratch clones.
3. **Artifacts + tier** (220-231) — durable artifact storage and
   pricing enforcement. The first time review cost becomes
   observable.
4. **Multi-tenant wiring** (240-260) — per-tenant App onboarding,
   OAuth/RBAC, pricing ladder. The platform can now serve
   outside users. BOOP-240 (path-based webhook routing +
   IngressRoute controller) is the wave's foundation: the
   receiver must know how to answer `/webhook/<slug>` before
   BOOP-241 can land the per-tenant App onboarding flow.
5. **UI replacement** (270-288) — store schemas backing the UI,
   OpenAPI spec, monorepo, primitives, then admin and tenant
   screens, finally deleting the old Go dashboard.
6. **CLI multi-tenancy** (289) — refactor the legacy token-based
   CLI into the per-tenant session model. Same auth, same RBAC,
   same data shape as the tenant UI; text-first and scriptable.
   The legacy `bun run review` developer tool stays unchanged as
   the offline / unmetered personal reviewer.
7. **Postgres + personas + experts** (290-292) — DB engine
   upgrade so every later ticket can lean on JSONB and
   advisory locks; then move persona and expert definitions
   out of code into rows the receiver seeds. Tier-based
   expert gating turns the pricing ladder into a feature.

## Stack landing order

- BOOP-200 → 201 → 202 → 203 landed (`d3afd81`) — runner core
  wave.
- BOOP-210 → 211 → 212 → 213 → 214 → 215 → 216 landed
  (`fe55231`, PR #230) — tenant foundation wave: schema,
  per-Job HMAC tokens, per-tenant PVC, Lease serialisation.
  See `docs/operations.md` for the BOOP-216 Lease runbook.
- BOOP-240 landed (`10014c6`) — path-based webhook routing
  wave: per-tenant `/webhook/{slug}` entry point with
  slug-first HMAC verify, Traefik `IngressRoute` controller
  emitting one `boop-webhook-<slug>` CR per tenant, legacy
  coexistence at `/webhook/legacy` for the migration window.
- BOOP-241 landed (`a60e19f`) — per-tenant GitHub App
  onboarding wave: `installation` /
  `installation_repositories` events land on the same
  per-tenant path, encrypt credentials via KMS, run
  OnboardTenantRepo per repo, upsert the admin membership,
  and reply with X-Boop-Session-Setup so the installer
  lands on /t/<slug>/home authenticated.
- BOOP-250 landed (`18097cf`) — GitHub OAuth user flow +
  session JWT wave: new internal/auth package with the
  per-tenant login/callback routes, the boop_session
  cookie, logout + jti revocation, the RequireSession
  middleware, and refresh-on-use. Install JWTs and OAuth
  JWTs mint through one shared SessionManager
  (BOOP_SESSION_JWT_SECRET), which is the contract
  BOOP-251's RBAC middleware verifies.
- BOOP-251 landed (`72dde2a`) — RBAC wave:
  RequireTenantRole (60s LRU membership cache, store
  authoritative, fail-closed) and RequirePlatformAdmin
  (platform_admin claim from BOOP_PLATFORM_ADMIN_IDS)
  gate the tenant + admin API surfaces; the first three
  endpoints — tenant summary, tenant-scoped runs, platform
  metrics — are live, and the rest of the matrix arrives
  with BOOP-273/274/275 on the same middlewares. The
  Phase 6 OAuth + RBAC wave is complete; pricing
  (BOOP-260) is next.
- BOOP-260 landed (`eb32671`) — pricing ladder wave: the
  tiers are explicit in docs/pricing.md and in one
  PlanSpec table the receiver enforces (onboarding =
  Solo rung, homelab seed = Power Solo rung, billing
  limits surfaced on the tenant summary endpoint). The
  Phase 7 pricing wave is complete; the UI-data wave
  (BOOP-270/271/272) is next.
- BOOP-270 landed (`86d9ba2`) — tenant-config wave: the
  settings surfaces' backing table plus atomic
  single-field patches with an audit trail. BOOP-271
  (review feedback) and BOOP-272 (tracked PRs) continue
  the UI-data wave on the same pattern.
- BOOP-271 landed (`f9651f5`) — review-feedback wave:
  the lens-tuning signal's table + helpers. BOOP-272
  (tracked PRs) finishes the UI-data wave; BOOP-273/274
  hang the API surface on all three.
- BOOP-272 landed (`3b24061`) — tracked-PRs wave: the
  receiver now tracks every PR it sees, and the review
  pipeline owns the status transitions through the run
  anchor. The UI-data store wave (BOOP-270/271/272) is
  complete; the API surface wave (BOOP-273/274/275/276)
  reads these tables next.
- BOOP-273 landed (`8a3e3c4`) — tenant-config API wave:
  `GET /api/tenants/<id>/config` and
  `PATCH /api/tenants/<id>/config/<field>` behind the
  BOOP-251 RBAC middlewares; per-field validators in
  `internal/tenantconfig` (422 with field + reason);
  `submitJob` inlines persona / models / budget / runner
  image as `BOOP_*_JSON` env vars after the BOOP-231 cap
  check, so the runner picks up UI edits without a
  deploy. BOOP-274/275 hang their endpoints on the same
  store tables + middlewares.
- BOOP-274 landed (`edb0f6a`) — feedback + PRs +
  reports + audit + KPI API wave: eight endpoints under
  `RequireSession` + `RequireTenantRole(member)` hang
  off the BOOP-251 RBAC middlewares. The store adds a
  v15 migration (`tracked_prs.triggered_by_user_id` +
  `triggered_by_login`, the by-user report index), a
  tenant-scoped audit listing helper, the four
  dimension report series (by-model / by-lens /
  by-user / by-repo), and the six-number tenant KPI
  block. The receiver pulls `submitJobCore` out of
  `submitJob` so the webhook path and the BOOP-274c
  on-demand POST share one write-free core (no
  double-response) and render their own wire shape.
  The on-demand POST checks the rate-limit token only
  after in-store + GitHub checks so a GitHub outage
  cannot burn the tenant's 10/hr quota. Feedback uses
  `assertRunInTenant` + `validateFindingPKsInRun` so
  cross-tenant feedback is rejected with 404 and a
  cross-run finding_pk is rejected with 422
  (positively proven by `TestBOOP274_FindingPKsScopedToRun`).
   The PR list joins on `AuthorUserID` (mine) and
   `TriggeredByUserID` (triggered_by) on
    `tracked_prs`. BOOP-275/276 hang their endpoints on
    the same store + middleware composition.
- BOOP-220 → 231 landed (`b46a4cf`, PR #231) — artifacts +
  tier wave: RustFS StatefulSet + bucket, receiver artifact
  presign endpoints, runner artifact capture/upload module,
  PriorityClasses, and per-tenant tier enforcement (plan-stamped
  PriorityClass + daily cap with a `rate_limited` ack).
- BOOP-306 → 316 landed (`4ffe6ff`, squashed from
  `feature/local-run-improvements`) — the OpenRouter +
  audit-hardening wave: provider routing + model fallback arrays
  (312), per-expert failure detail in the artifact (313), zod
  pinned 4.4.3 to dedupe with `@openrouter/agent` (314), per-stage
  stream thoughts to disk (315), audit economy (316), plus the
  306-311 SDK-native retry/caching/hygiene set. See the status
  section's wave bullet for the full breakdown.
- BOOP-289 (CLI) and BOOP-290 (Postgres) are siblings —
  both depend only on BOOP-288 and can land in either
  order.
- BOOP-291 (personas) depends on BOOP-290 (needs Postgres
  JSONB).
- BOOP-292 (experts) depends on BOOP-291.
- Terminal ticket: BOOP-292.
- BOOP-357 → 351 is the CodeGraph capability wave, and it is
  **implemented and awaiting review** on
  `feat/codegraph-context`. 346 (binary pin) gates everything; 347
  (base-ref index at onboarding) gates 348/349/350; 348 (briefing
  block) and 349 (agent tool) share `lib/codegraph.ts`; 350 feeds
  `<available-tests>`; 351 (history) is independent of the wave and
  ships under its own `code_history` flag. All of 348/349/350 sit
  behind the `code_graph` feature flag, so the shadow-mode
  measurements land before tenants see anything.

  Renumbered twice at merge time. 336..341 → 346..351 when main
  allocated 335..339 (receiver admin-SSO) and 341..345 (Decisions
  API); then 346..351 → 357..362 when PR #366 landed the
  retrospective wave into 346..356, cited from ~30 landed files
  including a migration. Same situation and the same call both
  times (see `eda9332`): main's numbering is landed, so this open
  branch is the one that moves. 357..362 is the last free block
  above it.

  Two findings from implementing it, both in the tickets now:

  - **358 fixed a live bug, not just a missing index.** The init
    Job mounted the PVC with no `subPath`, so it cloned to
    `<pvc>/repo` while every review Job read
    `<pvc>/<tenant>/<owner>-<name>/repo`. The review path's
    empty-PVC probe therefore failed on *every* review and
    re-cloned, and BOOP-214's init-time clone + full LFS pull were
    written to a tree nobody read.
  - **The wave's original measurements were off by ~14x.** A cold
    index is 4.6 s wall / 1.2 s indexing for 495 files (not 324
    ms), and the bundle adds **284 MB** to the image (not 180 MB).
    Every ticket's numbers are corrected against a real v1.6.2
    run; the *conclusions* held, but the figures did not.