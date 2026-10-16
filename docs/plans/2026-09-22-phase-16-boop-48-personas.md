# Plan: BOOP-48 — store: personas table + seeds + tenant addendum

Date: 2026-09-22 · Status: draft · Phase 16 · Ticket:
[BOOP-48](https://kaneo.qubitquilt.dev/dashboard/workspace/oU3pDQ3QuPnZceGTDLMqoPHJKH1w9ST7/project/ryxj7z8kv24su5m6eyqc1gzm/task/xb26pzmxv1qlue776vjjvybi)
(stack slot 43; depends on BOOP-47). Sibling plans:
[288](./2026-09-22-phase-13-boop-45-remove-old-dashboard.md)
· [289](./2026-09-22-phase-14-boop-46-cli-multi-tenancy.md)
· [290](./2026-09-22-phase-15-boop-47-postgres.md)
· [292](./2026-09-22-phase-17-boop-49-experts.md).

## Goal (ticket, restated)

Persona ownership moves to the DB: three seeded platform
personas (`direct`, `lighthearted`, `formal`) with typed
bodies + `addendum_slots`; tenants pick a `persona_id` and
layer a `persona_addendum`; the receiver assembles the
resolved prompt; the runner consumes it via env. Exit
criterion: seed-on-start, the lighthearted PATCH with
`{forbidden_behaviors: ["dad jokes"], tone_sliders:
{humor: 1}}` reaches the next Job's `BOOP_PERSONA_JSON`,
`humor: 0` flips the next Job, homelab stays `direct`.

## Current state (verified)

- Persona today: `jobbuilder.go` stamps
  `BOOP_PERSONA_JSON` from the tenant's `PersonaConfig`
  (the BOOP-27 `tenant_config.persona` FieldDocument);
  the runner reads it in `config.ts` and assembles prompts
  in `prompt_parts.ts`; the persona flourishes live in
  `skills/boop/resources/persona.md`.
- BOOP-39's landed persona screen edits the legacy
  `{name, voice, signature, vocabulary, sample_lines}`
  shape — 291 migrates that blob and reworks the screen
  (the ticket's UI-extensions section).
- The admin preview endpoint (291h) is the receiver half
  of BOOP-44's forward reference — this ticket ships the
  endpoint; the web-admin preview pane ships with it
  (settings/personas page is absent today, per 287 D9).

## Decisions

D1 — Migration **v21** (after 288's v20): `personas` table
per 291a (id/display_name/description/body jsonb
incl. `addendum_slots` + `hard_rules`/`soft_rules`,
`tier_min` default `solo`, stamps) plus the
`tenant_config` extension (`persona_id` FK nullable,
`persona_addendum` jsonb, GIN index, `jsonb_typeof` CHECK,
2kB `notes` cap). Data migration per 291c: legacy
`persona` blob → `persona_addendum.notes` (JSON-encoded
text), `persona_id` left NULL, idempotent guard.

D2 — Seeds per 291b: fixture JSONs at
`apps/receiver/personas/{direct,lighthearted,formal}.json`
read via `embed.FS`, inserted idempotently on first start
(`ON CONFLICT (id) DO NOTHING`). Editing is admin-API-only
(291h) — never a fixture edit.

D3 — Assembly in `internal/persona/assemble.go` per 291d:
`Assemble(ctx, tenantID, slug)` → `{body, addendum,
resolved}` with the four-step addendum algorithm
(vocabulary → soft_rules sentences; forbidden terms/
behaviors → `addendum_constraints`; tone sliders → notes;
naming/notes → `addendum_guidance`). Hard rules survive
everything (291g's in-prompt lock statement ships with the
fixture bodies).

D4 — Job threading per 291e: `BOOP_PERSONA_JSON` (resolved
body), `BOOP_PERSONA_ADDENDUM_JSON` (raw addendum),
`BOOP_PERSONA_SLUG`. The runner's config gains the sibling
fields and the `persona=<slug> addendum.size=<bytes>` log
line (291f). `config.ts` + `prompt_parts.ts` updates per
291f; the flourishes resource stays.

D5 — Tenant pick endpoint: `PATCH
/api/tenants/<id>/config/persona` accepts the combined
`{persona_id, persona_addendum}` body — the 291h extension
of the BOOP-30 patch surface, with
`internal/tenantconfig/persona.go` validators reworked to
the new shape (422s per 291i: notes ≤ 2000 chars,
forbidden_terms ≤ 200, slider ranges, tier-gated persona_id).
Spec additions; the two new fields join the
TenantConfigField enum.

D6 — Admin CRUD per 291h: `GET /api/admin/personas[/<id>]`,
`PATCH /api/admin/personas/<id>` (body/description/
tier_min, audited `persona.<id>.update`), and `POST
/api/admin/personas/<id>/preview` (fake walkthrough + diff
→ one finding under the proposed persona + addendum,
rate-limited 10/h/admin). **The BOOP-44 preview pane in
web-admin lands with this ticket** — the endpoint without
the pane is the half the evaluation flagged; close both
halves here.

D7 — Screen rework (the ticket's UI extensions): the
landed persona page gains the persona picker (tier-filtered,
description under each) and the structured addendum editor
(vocabulary table, forbidden-terms chip input, tone
sliders, 2kB notes textarea with live count). The legacy
persona freeform editor retires with the data migration.

D8 — Tier gate: `persona_id` PATCH rejects a persona whose
`tier_min` exceeds the tenant's plan — same gate shape
BOOP-49 reuses for skills.

## Work plan

1. Migration v21 + store helpers + seed (embed.FS) (D1/D2).
2. `internal/persona/assemble.go` + schema validators +
   tests (291j) (D3/D5).
3. jobbuilder: PersonaBundle env threading (291e) + spec
   additions for the new fields (D5 of 291e).
4. Tenant PATCH config/persona + admin CRUD + preview (D6)
   - spec + api-drift clean.
5. Runner: config.ts + prompt_parts.ts + the log line
   (291f) + hard-rules block (291g).
6. Screen rework (D7) + billing-page-adjacent nothing else.
7. Verify + docs + land.

## Build order & commands

```
make -C apps/receiver test && make -C packages/api-client api-drift
pnpm --filter boop-runner test
# manual: first start → three persona rows
# manual: PATCH persona → audit row → next Job env carries the
#         bundle; runner log line shows slug + addendum size
# manual: humor 1 → 0 flip changes the next Job
# manual: solo tenant PATCHing a team-tier persona → 422
```

## Exit criterion mapping

Every clause maps to the checklist above; the homelab
default (`direct`, current behavior) is the seed's default
row + the data migration's NULL-persona_id fallback.

## Doc & CI touchpoints

- docs/receiver.md: personas endpoints + assembly contract.
- docs/runner.md: `BOOP_PERSONA_ADDENDUM_JSON` +
  `BOOP_PERSONA_SLUG` env contract + the log line.
- docs/pricing.md: persona `tier_min` note (pre-gate for
  292's full ladder).
- docs/product.md: the picker + addendum editor.
- tickets README: land BOOP-48 (and BOOP-44's pane).

## Risks / open questions

- The preview endpoint spends LLM budget — the 10/h/admin
  rate limit is the ticket's number; keep the model call
  on the receiver's platform key.
- The data migration must not lose tenant-side persona
  customization — the round-trip test (blob → notes →
  read-back) is part of 291j.
- The addendum editor's chip/slider UX should reuse the
  BOOP-35 primitives (ConfigForm generic + a small
  `ChipInput` if needed) — no new framework.

## Effort

3 days: migration + seed 0.5d, assembly + tests 0.5d, job
threading + runner 0.5d, admin API + preview 0.5d, screen
rework 0.5d, docs + verify 0.5d.
