# Plan: BOOP-39 — web-tenant: settings (persona, models, skills)

Date: 2026-09-21 · Status: draft · Phase 12 · Ticket:
[BOOP-39](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/dyulelpqxv089x884m3c7fym)
(stack slot 34; depends on BOOP-30 (landed), BOOP-37,
BOOP-35). Wave plans:
[279](./2026-09-21-phase-11-boop-36-admin-auth-tenants.md)
· [280](./2026-09-21-phase-12-boop-37-tenant-auth-home-runs.md)
· [281](./2026-09-21-phase-12-boop-38-tenant-run-detail.md)
· [283](./2026-09-21-phase-12-boop-40-tenant-settings-infra.md)
· [284](./2026-09-21-phase-12-boop-41-tenant-settings-mgmt.md)
· [285](./2026-09-21-phase-12-boop-42-tenant-reports-prs-billing.md)
· [286](./2026-09-21-phase-11-boop-43-admin-tenant-detail.md)
· [287](./2026-09-21-phase-11-boop-44-admin-platform-views.md).

## Goal (ticket, restated)

The three highest-value tenant-admin config screens:
persona, per-stage models, and the skill set (the ticket
says "lenses" — see D1). Exit criterion: a persona edit
reaches the next runner Job; the walkthrough model switch
passes test-connection; disabling the `deep` skill makes
the next Job skip it.

## Current state

- `GET /api/tenants/{id}/config` + `PATCH
  /api/tenants/{id}/config/{field}` are landed (BOOP-30),
  behind `RequireTenantRole(admin)`, with per-field
  validators in `internal/tenantconfig` (`persona.go`,
  `fields.go`, `schema.go`) and 422 field+reason errors.
- `submitJob` already inlines persona / models / budget /
  runner image as `BOOP_*_JSON` env on the next Job
  (BOOP-30) — the "next Job picks it up" half of the exit
  criterion is receiver-complete.
- Spec field enum (TenantConfigField): `persona, models,
  default_skill_set, budget, runner_image,
  runner_resources, setup_manifest, retention,
  allowed_repos, custom_skills`.
- No endpoint exists to probe a model's availability, and
  the skill catalog is not exposed over the API.

## Decisions

D1 — Naming: the spec and the receiver validators say
`default_skill_set` + `custom_skills`; the ticket's
"lenses / default_lens_set / custom_lenses" vocabulary
predates the skills rename. Build against the spec names
and flag the ticket wording for the landing commit.

D2 — Client-side zod schemas mirror
`internal/tenantconfig` one-for-one (persona: name, voice,
signature, vocabulary, sample_lines; models: per-stage
model/temperature/max_tokens; skills: platform ids +
custom prompt docs). The Go validators are the source of
truth; the spec's `FieldDocument` keeps the wire honest.
Any validator change is a spec change first (drift gate).

D3 — Test-connection needs a receiver endpoint (the
browser must not hold any OpenRouter key). Add `POST
/api/tenants/{id}/models/test {model}` → probes
OpenRouter's models endpoint using the receiver's
platform-level `BOOP_OPENROUTER_API_KEY` and returns
model metadata or a 400 with the provider error. The
per-tenant BYOK variant arrives with BOOP-40's secrets
work. Spec + receiver addition in this ticket.

D4 — The skill catalog is static; expose it once: `GET
/api/skills` (session-gated, no tenant scope) returning the
28-skill catalog (id + title), read from the same source
the runner ConfigMap renders from. `PATCH
config/default_skill_set` toggles membership; `PATCH
config/custom_skills` carries the custom-prompt documents.
"Add custom skill" writes into `custom_skills`.

D5 — Persona preview is client-side template composition
(name + voice + sample lines over a canned "good catch"
diff snippet) — no LLM call. The LLM-backed preview is
BOOP-44's forward reference (needs BOOP-48).

D6 — Models screen rows mirror the validator's stage keys
(walkthrough, classify, experts:code-quality …
experts:deep, narrate, ste-polisher — confirm exact keys
in `internal/tenantconfig` at implementation). Each row:
model dropdown (fed by the test-connection metadata list),
temperature slider, max-tokens input; "use defaults" row
reset; per-row "test connection" (D3).

D7 — Every screen is `ConfigForm`-driven (BOOP-35 278d):
zod schema (D2) + `onSave` → `patchTenantConfigField(field,
doc)`; server 422 field+reason errors merge into field
errors; admin-role gate enforced by `RequireGate`-style
middleware plus a server-side role check before render
(the middleware gates the path; the page checks the claim's
role for the admin-only nav).

## Work plan

1. Receiver: `POST .../models/test` (D3), `GET /api/skills`
   (D4), spec additions, api-drift clean.
2. web-tenant: `settings/layout.tsx` nav (persona, models,
   skills + BOOP-40/BOOP-41 entries as links).
3. Persona screen: ConfigForm + preview pane (D5) →
   PATCH `persona`.
4. Models screen: per-stage rows (D6) + test-connection
   wiring → PATCH `models`.
5. Skills screen: catalog list + toggles + custom-skill
   form → PATCH `default_skill_set` / `custom_skills`.
6. Verify + docs.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm typecheck && pnpm lint && pnpm test
pnpm --filter @boop/web-tenant dev
# manual: edit persona → PATCH 200 → next Job env shows it
#   (verify via the Job spec in the cluster or the audit row)
# manual: switch walkthrough model → test connection 200
# manual: disable deep → next Job's skill list omits it
```

## Exit criterion mapping

- Persona edit reaches the next Job → PATCH lands in
  `tenant_config`; `submitJob` inlining is landed
  (BOOP-30) — verify via the audit row + Job env.
- Test-connection 200 → D3.
- Disabled skill skipped by the next Job →
  `default_skill_set` PATCH + the runner's existing
  skill-set consumption — verify on one seeded run.

## Doc & CI touchpoints

- docs/receiver.md: the two new endpoints.
- docs/development.md: settings screens local verification
  (how to read the next Job's `BOOP_*_JSON` env).
- tickets README: land BOOP-39 (with the lens→skill
  wording note).

## Risks / open questions

- Stage-key parity between the validator and the screen —
  mirror, don't fork; a mismatch is a 422 at PATCH time
  (visible, not silent).
- `GET /api/skills` reading the catalog: source it from the
  repo's catalog files at receiver build/embed time, not
  the cluster ConfigMap (the receiver may run where the
  ConfigMap doesn't exist).
- Custom-skill prompt validation depth (length, STE lint)
  mirrors the validator's checks; keep both sides honest.

## Effort

2 days: receiver endpoints 0.5d, layout + persona 0.5d,
models 0.5d, skills 0.25d, verify + docs 0.25d.
