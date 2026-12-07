# Personas and skills in Boop

Two mechanisms. Two axes.

- A **persona** decides how the review _sounds_. It is prose: voice, vocabulary, hard rules, and the small set of things a tenant may tune about them.
- **Skills** decide what the review _looks at_. They are checklists: narrow, one question each, dispatched as separate model passes over the diff.

They meet in exactly one place — the narrator's prompt. The persona block sets the voice; the skill bodies set the checklist the narrator is summarizing. Neither changes the other.

|                 | Persona                                              | Skill                                                          |
| --------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| Question        | How should this review read?                         | What should this review check?                                 |
| Shape           | One JSON document + one addendum                     | One markdown file per skill, with YAML frontmatter             |
| Authored by     | Platform admin (the voice); tenant admin (the tweak) | Platform engineer (the checklist)                              |
| Stored          | `personas` table + `tenant_config.persona`           | `skills` table (DB mirror) + the runner ConfigMap              |
| Narrowed by     | The tenant's plan (`tier_min`)                       | The tenant's plan, the allow-list, the packet ceiling          |
| Lands in prompt | `## Boop's bark (persona, optional)`                 | `## Skills (read each, apply the checklist, capture findings)` |
| Affects         | The summary prose only                               | The findings themselves                                        |

---

# Part 1 — Personas

## 1.1 The persona document

A persona is a row in the `personas` table (`apps/receiver/internal/store/personas.go`):

| Column         | Meaning                                       |
| -------------- | --------------------------------------------- |
| `id`           | The slug (`direct`, `lighthearted`, `formal`) |
| `display_name` | Label in the pickers                          |
| `description`  | One line, shown to the tenant admin           |
| `body`         | JSONB — the persona document itself           |
| `tier_min`     | The cheapest plan allowed to pick it          |

The body is the document the runner assembles prompts from. Its shape (mirrored by `personaDoc` in `apps/receiver/internal/persona/assemble.go`):

```json
{
  "name": "Boop",
  "voice": "Terse, fact-first, evidence-led. Every sentence earns its place.",
  "signature": "Boop",
  "vocabulary": ["finding", "evidence", "rationale"],
  "sample_lines": {
    "tldr_openers": ["Here is the review."],
    "praise_openers": ["Clean change."]
  },
  "hard_rules": ["Every finding names a path and a line."],
  "soft_rules": ["Short sentences."],
  "addendum_slots": { "notes": true, "tone_sliders": false }
}
```

**Hard rules are the lock.** They survive every mutation — the addendum can soften soft rules, never these. The runner renders them into a `## Hard rules (non-negotiable)` block and tells the model to honor them above all other context.

**`addendum_slots` is the contract with the tenant.** Each key says whether this persona honors that addendum field. A `direct` persona ignores `tone_sliders` entirely: the tenant sets the slider, the assembly drops it, nothing complains. That is deliberate — the slot matrix is the persona's way of saying "these knobs are mine."

## 1.2 The three platform voices

Seeded from `apps/receiver/personas/{direct,lighthearted,formal}.json` on first boot (`cmd/receiver/main.go` → `SeedPersonas`). The seed is idempotent — `ON CONFLICT (id) DO NOTHING` — so editing the fixture never clobbers an operator-tuned voice. You PATCH the row instead.

| Slug           | Honors                                                                   | Character                                                       |
| -------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `direct`       | `naming_conventions`, `notes`                                            | Terse, fact-first, evidence-led. No humor, no hedging. Default. |
| `lighthearted` | all six                                                                  | A knowledgeable colleague who enjoys the work. Honors sliders.  |
| `formal`       | `vocabulary_overrides`, `forbidden_terms`, `naming_conventions`, `notes` | Precise, careful, neutral. Corporate register.                  |

All three carry the same first two hard rules ("every finding names a path and a line", "every finding cites a why"). The third hard rule is what makes them different voices:

- `direct` — "No humor. No hedging. State the finding and move on."
- `lighthearted` — "Correctness findings are stated plainly, never softened into ambiguity."
- `formal` — "Recommendations are separated from defects."

`direct` is `persona.DefaultPersonaSlug`: a NULL `persona_id` resolves to it.

## 1.3 The tenant addendum

The tenant's knob set lives in `tenant_config` under the `persona` field, as `{persona_id, persona_addendum}`. The addendum is validated on write (`persona.ValidateAddendum`, `apps/receiver/internal/persona/addendum.go`):

| Field                  | Type                  | Limit                                      |
| ---------------------- | --------------------- | ------------------------------------------ |
| `vocabulary_overrides` | array of `{from, to}` | 200 pairs; both keys required, no extras   |
| `forbidden_terms`      | array of strings      | 200 entries, each non-empty                |
| `forbidden_behaviors`  | array of strings      | 200 entries, each non-empty                |
| `tone_sliders`         | object of numbers     | `humor` 0–2; `formality`, `verbosity` −2–2 |
| `naming_conventions`   | string                | —                                          |
| `notes`                | string                | 2000 chars                                 |

Unknown keys are rejected outright. The API returns 422 with `{field, message}`; the store's CHECK constraints are the backstop for writes that bypass the API.

**The plan gate.** A tenant may only pick a persona whose `tier_min` their plan covers (`persona.ValidatePersonaChoice`). The ladder is `solo` < `power_solo` < `team` < `enterprise`; an unknown plan ranks lowest, so a typo fails closed.

## 1.4 Assembly

`persona.Assemble(ctx, store, tenantID, slug)` resolves the bundle the Job runs under:

1. Load the persona row (`slug` empty → `direct`).
2. Load the tenant config; take `persona_addendum`.
3. If the addendum is non-empty, decode it and run `applyAddendum`.
4. Marshal the resolved document.

`applyAddendum` is a four-step algorithm, and each step is gated on the persona honoring that slot:

| Step | Addendum field                           | Becomes                                                                                                        |
| ---- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1    | `vocabulary_overrides`                   | `soft_rules` sentences: "Use 'X' instead of 'Y' unless quoting user text."                                     |
| 2    | `forbidden_terms`, `forbidden_behaviors` | `addendum_constraints` — read verbatim by the runner; the runner labels them "never do these"                  |
| 3    | `tone_sliders`                           | `addendum_guidance` notes with named levels: `Humor: 1 (light; dad jokes permitted)`, `Formality: 0 (neutral)` |
| 4    | `naming_conventions`, `notes`            | `addendum_guidance` notes: "Naming conventions: …", "Notes: …"                                                 |

The result carries four lists the runner renders as separate blocks: `hard_rules`, `soft_rules`, `addendum_constraints`, `addendum_guidance`. The hard rules are untouched by all four steps.

An unknown slug surfaces `store.ErrUnknownPersona`; the job builder maps that to the default persona rather than failing the review.

## 1.5 Transport

Three Job env vars (`apps/receiver/internal/webhook/jobbuilder.go`):

| Var                          | Content                                             |
| ---------------------------- | --------------------------------------------------- |
| `BOOP_PERSONA_JSON`          | The **resolved** document (body + addendum applied) |
| `BOOP_PERSONA_ADDENDUM_JSON` | The **raw** tenant addendum — logged, not applied   |
| `BOOP_PERSONA_SLUG`          | The resolved persona id                             |

The runner logs `persona=<slug>` and `addendum.size=<bytes>` at Job start.

## 1.6 The runner's side

`buildBoopPrompt` (`apps/runner/src/lib/openrouter/prompt.ts`) loads the persona:

1. If `BOOP_PERSONA_JSON` is set, `renderPersonaDoc` flattens it into markdown. A corrupt document logs and falls back.
2. If nothing rendered, the mounted `skills/boop/resources/persona.md` is read instead — the curated pool of pug flourishes.

`renderPersonaDoc` emits, in order: `# {name}'s bark`, the voice, `Signature:`, a `## Vocabulary` list, `## TL;DR openers`, `## "What this PR does well" openers`, `## Hard rules (non-negotiable)`, `## Soft rules`, `## Addendum constraints (never do these)`, `## Addendum guidance (honor; does not override the hard rules)`. Empty sections are skipped. A document with no usable content returns `null` and the fallback fires.

The block lands in the prompt as `## Boop's bark (persona, optional)`.

**Scope: the persona governs the summary only.** The narrator samples one flourish into the TL;DR opener, the "what this PR does well" opener, or the line after the closing token. It never appears in an inline comment body, and not on a single-line review.

## 1.7 Surfaces

| Surface                         | Route / path                                                  | What it does                                          |
| ------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------- |
| Tenant picker + addendum editor | `apps/web-tenant/src/app/t/[slug]/settings/persona/`          | Pick a voice, edit the addendum                       |
| Tenant persona list             | `GET /api/tenants/{id}/personas`                              | Read-only list of voices the plan allows              |
| Tenant config write             | `PATCH /api/tenants/{id}/config/{field}` with `field=persona` | `{persona_id, persona_addendum}` → validated, audited |
| Admin CRUD                      | `GET/PATCH /api/admin/personas[/{id}]`                        | Edit the live persona body, description, tier         |
| Admin preview                   | `POST /api/admin/personas/{id}/preview`                       | Compose a fake review under the proposed voice        |
| Admin preview UI                | `apps/web-admin/src/app/settings/persona-preview/`            | Renders the preview finding                           |

The admin preview calls OpenRouter directly (`openai/gpt-4o-mini` by default) with the persona body + proposed addendum + hard-rules lock, and asks for one finding. It is rate-limited at 10/hour/admin because it spends the platform key.

---

# Part 2 — Skills

## 2.1 One skill, one file

A skill is a markdown file under `apps/k8s/base/runner-config/skills/boop/review/`. YAML frontmatter carries the metadata; the body is the checklist.

```markdown
---
name: naming-clarity
description: Flags names that fail to communicate what they hold or do — framed around the misread they cause, not the preference they violate.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Naming Clarity

## Checklist

- Do variable and parameter names communicate what they hold, not just their type?
```

| Field           | Meaning                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | The dispatch key. Also the file name.                                                                                                             |
| `description`   | One line. The skill's summary: the menu entry the classifier ranks from, and the facet line the per-skill brief opens with.                       |
| `effort`        | 1–3. Intended as prompt-emphasis depth for the per-skill brief. Metadata only: it does not gate selection, and nothing reads it at runtime today. |
| `bucket`        | `correctness` or `pattern`. Groups the catalog for the status-comment checklist rows (`skillsForBucket`). Also unread at runtime today.           |
| `question_kind` | The kind of question the skill answers. Must match its bundle's.                                                                                  |

Files starting with `_` are shared fragments, not skills:

- `_contract.md` — the shared review contract (scope, tiers, voice, non-issue rules). Prepended to **every** dispatched skill's system prompt.
- `_bundles.yaml` — the concern bundle definitions (see 2.4).
- `_catalog-pin.json` — the catalog pin.

There are **30 skills** in the catalog today.

## 2.2 The generator

`apps/runner/scripts/gen-skill-index.ts` is the only way the catalog changes. One run rewrites six artifacts:

| #   | Artifact                                             | Consumer                                                          |
| --- | ---------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | `apps/runner/src/lib/experts/skill_index.gen.ts`     | The runner's import-time catalog (metadata only, no fs at import) |
| 2   | `apps/runner/src/lib/experts/bundle_index.gen.ts`    | The runner's concern-bundle catalog                               |
| 3   | `apps/receiver/skills/skill_seed.json`               | The receiver's `skills` table seed                                |
| 4   | `apps/receiver/skills/bundle_seed.json`              | The receiver's bundle tables seed                                 |
| 5   | `apps/k8s/base/kustomization.yaml`                   | The ConfigMap `files` entries (one per skill)                     |
| 6   | `apps/receiver/internal/webhook/skillvolumes_gen.go` | The ConfigMap `KeyToPath` items the Job mounts                    |

The skill **bodies** stay in the ConfigMap and are read at runtime from `configSrc/skills/boop/review/`. The **metadata** is compiled into the runner image. A test (`gen-skill-index.test.ts`) re-parses every `.md` frontmatter and fails CI if the generated index drifts from the directory.

## 2.3 The database catalog

The runner's catalog is the shape; the DB is the gate. `skills` table columns: `name`, `display_name`, `description`, `bucket`, `effort`, `file`, `prompt_template`, `model_default`, `temperature_default`, `tier_min`, `max_concurrency`, `enabled`.

`store.resolveEligibleSkills` (`apps/receiver/internal/store/skills.go`) computes one tenant's dispatch gate in a single pass:

1. `enabled` — an admin can switch a skill off for everyone.
2. Tier-eligible — `skills.tier_min` must be ≤ the tenant's plan.
3. `default_skill_set` allow-list — the tenant's own list. Null or empty means _the whole eligible set_.
4. Ordered by name.

`store.ResolveSkills` projects that gate into the Job's `BOOP_SKILLS_JSON`: `{tenant_id, plan, tier_min, quota, skills}`. The skills array is the **full eligible menu, not capped** — the ceiling is applied at dispatch, not here, so a confident pick is never silently dropped.

**The tier packet ceiling** lives in `tier_skill_quotas` (`max_packets_per_review`): solo 3, power_solo 5, team 8, enterprise 12. An unknown tier falls back to the smallest rung, never to unbounded.

## 2.4 Concern bundles

A concern bundle is a named group of skills that answer the **same question kind**. `_bundles.yaml` declares them beside the skill bodies:

```yaml
contract_kinds: [api, behavior, data, docs, ops]
bundles:
  - name: maintainability
    question_kind: maintainability
    description: Does the code stay easy to change?
    contract_kinds: [api, behavior, data]
    always_on: true
    skills: [mixed-responsibilities, module-cohesion, complexity-hotspots, ...]
```

The vocabulary of contract kinds is closed. The checks are **hard errors**, not warnings (`apps/runner/src/lib/experts/bundle_catalog.ts`):

- a bundle that mixes question kinds is rejected;
- a skill that belongs to no bundle is rejected;
- a skill that belongs to two bundles is rejected;
- a bundle that names a skill the catalog does not have is rejected;
- a bundle that names a contract kind outside the vocabulary is rejected;
- a bundle named `not_applicable` is rejected (that name is reserved for the assignment's "no concern of its own" option).

The eight bundles today:

| Bundle            | Question kind   | Always on | Contract kinds           | Skills |
| ----------------- | --------------- | --------- | ------------------------ | ------ |
| `failure`         | failure         | no        | api, behavior, data, ops | 6      |
| `behavior`        | behavior        | no        | api, behavior, data      | 2      |
| `verification`    | verification    | no        | api, behavior, data      | 5      |
| `maintainability` | maintainability | **yes**   | api, behavior, data      | 8      |
| `boundaries`      | boundaries      | no        | api, behavior, data, ops | 5      |
| `interface`       | interface       | no        | api                      | 2      |
| `documentation`   | documentation   | **yes**   | docs                     | 1      |
| `performance`     | performance     | no        | api, behavior, data      | 1      |

An always-on bundle is mandatory for every contract of the kinds it applies to — the concern cannot go unrun the way a category lost a ranking used to.

`store.ResolvePacketSet` (`apps/receiver/internal/store/packets.go`) reads the **same gate** — enabled, tier, allow-list, ceiling — and produces `BOOP_PACKET_SET_JSON`: `{tenant_id, plan, quota, bundles: [{name, question_kind, description, contract_kinds, always_on, eligible_skills}], always_on}`. A bundle whose skills are all unrunnable drops out of the set entirely; a bundle with some runnable skills keeps those and drops the rest. `eligible_skills` is therefore what the receiver left in the bundle after the allow-list, the tier, and the enabled rows were applied.

**Two menus, two owners.** This is the part that bites:

- The **skill menu** is the tenant's resolved skill set (`BOOP_SKILLS_JSON`). `configureResolvedSkills` owns it.
- The **bundle menu** is the concern bundles the tenant's tier may dispatch (`BOOP_PACKET_SET_JSON`). `configureResolvedBundles` owns it.

The bundle's `eligible_skills` narrows further — a skill outside the tenant's skill set is not dispatchable even if the bundle names it. A bundle named without a skill list dispatches nothing; a missing list is not read as "the whole catalog".

## 2.5 Runtime: two dispatch paths

The review stages, in order (`apps/runner/src/lib/workflow.ts`):

```
scope → select → repo-context → ci-artifact → rules → pr-narrative
  → walkthrough → code-graph → learnings → mined-rules → risk-areas
  → prior-adjudications
  → survey → assignment → plan → [dispatch] → gather → obligations
  → static-analysis → kill-filter → pre-existing-gate → prior-findings
  → relevance-provenance → meta-review → adversary → adversary-traps
  → narrate → ste-lint-mechanical → ste-lint-polisher → reflection
```

The dispatch stage (`reviewDispatchSubStage`, BOOP-1377) has **two paths**, and knowing which one ran explains most of the pipeline's behavior.

**The plan path — the primary one.** The survey names the contracts the change touches; the assignment picks a concern bundle per contract; the plan gives every changed range to exactly one packet. Coverage is set equality over the ranges, not a judgment call. A plan that cannot be produced, an assignment that cannot be made, or a plan that leaves a changed range unassigned all **reject the plan** rather than dispatch a partial review.

**The skill dispatch path — the fail-open fallback.** No plan means the pre-plan path runs: the chunk partition and the type-ranked skill panel. The stage sets `state.classifierDegraded = true`, and the narrate stage turns that into a coverage gap and a capped confidence, so a fallback review never reads as a planned one. The summary states that the fallback ran.

### The fallback path in detail

**Pick the panel.** `pickExperts` resolves the dispatch list from two sources, in priority order:

1. `classification.ranked` — the classifier's picks from the tier menu: the top of the list via `selectSkills`, topped up to the ceiling from the menu when the list is short.
2. The resolved menu itself — `menuRankedForType` puts the PR type's pool first (when those names are in the menu), then the rest of the tier-eligible set in catalog order.

The per-type pools live in `apps/runner/src/lib/experts/pr_type_pools.ts`. The `unknown` pool is `mixed-responsibilities`, `silent-fallbacks`, `naming-clarity`.

> The LLM classifier (`classify.ts` → `defaultClassify`) has no production caller in the current pipeline — the plan path superseded it. The PR type now rides on the PR narrative (`state.prNarrative.classification`), carried forward from the prior summary. The fallback dispatch reads `state.classification`, which the pipeline does not write, so in practice the fallback panel is the `unknown` pool followed by the resolved menu in catalog order.

**Ceiling.** `dispatchCeiling()` in registry order:

1. the tenant's tier quota (when the receiver resolved one),
2. the complexity decision's ceiling (`BOOP-94`, consulted only when no quota is bound),
3. `MAX_DISPATCH_SKILLS` = 10.

`selectSkills` takes the top of the ranking the ceiling allows, skipping names that are not dispatchable.

**Two more narrowing steps before dispatch:**

- A tenant that configured a `default_skill_set` gets that set as the panel — it replaces the ranked pick entirely. Tenant-authored lenses join the panel after the defaults.
- The whole panel (catalog and authored together) is capped, so one review costs one predictable number of expert calls.

**Dispatch.** Skills run through a bounded pool (`BOOP_EXPERT_CONCURRENCY`, default 3 at a time). Each skill's system prompt is:

```
_contract.md          (shared contract: scope, tiers, voice, non-issues)
---
<the skill's body>    (this skill's checklist only)
---
<language rule layer> (the checklist for the language of the files in scope)
```

The per-language rule layer (`BOOP-305`) merges **over** the system layer and comes last, so it wins a conflict. A chunked pass narrows the layer to that chunk's files, so an expert never carries a checklist for a language its scope does not contain. The rule files live in `skills/boop/rules/` (`typescript.md`, `go.md`, `python.md`, `rust.md`, `javascript.md`, resolved through `_resolution.json`).

**Gather, filter, refine.** Findings come back from every skill. A mechanical kill-filter drops rule-violating ones; the prior-findings stage seeds the ledger's earlier adjudications; the meta-review stage is a challenge → refine loop bounded by `BOOP_META_REVIEW_PASSES` (default 2).

**Partial failure is explicit.** One failed skill must not erase or block the rest. A skill that cannot run is recorded in `runExperts.failed`, and the narrator posts the partial-failure variant with low confidence. An empty dispatch is not a clean pass — it synthesizes a failed entry rather than reading as "0 findings → approval".

**Packets — the primary path.** A packet reads only its own ranges — the diff tool is scoped to them, so a packet cannot read the rest of the change set — and its prompt carries the shared contract, the bundle's skill bodies, the rule layer, the contract cards, and the packet's own question (`bundleQuestion`). The bounded pool, the crash-resume snapshot, the budget-aware per-call ceiling, and the telemetry all carry over unchanged: there is no second pool.

## 2.6 Surfaces

| Surface               | Route / path                                                            | What it does                                          |
| --------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| Tenant skills page    | `apps/web-tenant/src/app/t/[slug]/settings/skills/`                     | Toggle skills in the allow-list; author custom lenses |
| Tenant skills read    | `GET /api/tenants/{id}/skills`                                          | The resolved list, eligible count, quota, plan        |
| Tenant config write   | `PATCH /api/tenants/{id}/config/{field}` with `field=default_skill_set` | The allow-list                                        |
| Admin CRUD            | `GET/PATCH /api/admin/skills[/{name}]`                                  | Edit tier, enabled, model, temperature, concurrency   |
| Catalog (public read) | `GET /api/skills`                                                       | The catalog for the tenant console                    |

Custom lenses (BOOP-30) live on `tenant_config.custom_skills` as `{name, prompt, model?, temperature?}` and ride the same `BOOP_CUSTOM_SKILLS_JSON` env. A custom skill resolves through the expert-overrides seam **before** the registry lookup, so a tenant skill can shadow a same-named catalog entry — tenant intent wins.

---

# Part 3 — Where the two meet

## 3.1 The narrator's prompt

The narrator is the only stage that sees both. Its prompt is assembled in this order:

```
## Skill: boop (orchestrator)         ← SKILL.md: voice contract, tiers, ID scheme, output spec
## Skills (read each, apply ...)       ← the inlined skill bodies (see below)
## Boop's bark (persona, optional)     ← the resolved persona document
--- DATA (PR-controlled — untrusted)   ← the diff, the scope, the repo context
```

The persona block sits after the skills, so the voice lands last — closest to the text the narrator writes.

**Which skill bodies get inlined depends on the path.** The narrator's skill list comes from `ctx.dispatchedSkills`, which the narrate stage derives from `state.lensTelemetry`:

- **Fallback path** — the lens names are catalog skills, so the bodies of the skills that actually ran are inlined.
- **Plan path** — the lens names are `packet-<index>`, which map to no catalog file, so nothing is inlined. The packets' findings arrive as source material instead.

When there is neither a walkthrough nor any finding, the prompt falls back to single-LLM mode and inlines the whole catalog — the long list _is_ the checklist.

## 3.2 Division of labour

| The review is bad because…                 | Fix                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| It read everything and found nothing       | **Skills** — the plan assigned the wrong concern bundles, or the ceiling was too tight to cover the change. |
| It found the right thing and said it badly | **Persona** — the voice, vocabulary, or hard rules are wrong for this tenant.                               |
| It found a real defect but hid it in prose | **Skills** — the skill's tier calibration, or the kill-filter.                                              |
| It made a joke in a blocking finding       | **Persona** — a `hard_rules` violation, or a persona that was not the one the tenant picked.                |

## 3.3 Who can change what

| Change                                   | Who               | How                                                      | Lands where                           |
| ---------------------------------------- | ----------------- | -------------------------------------------------------- | ------------------------------------- |
| The review's voice                       | Platform admin    | `PATCH /api/admin/personas/{id}`                         | The `personas.body` row               |
| A tenant's voice tweaks                  | Tenant admin      | `PATCH /api/tenants/{id}/config/persona`                 | `tenant_config.persona_addendum`      |
| Which persona a tenant uses              | Tenant admin      | The same PATCH, `persona_id`                             | `tenant_config.persona_id`            |
| A skill's checklist                      | Platform engineer | Edit `review/<name>.md`, run the generator               | The ConfigMap + the generated indexes |
| Which skills a tenant may run            | Tenant admin      | `PATCH .../config/default_skill_set`, or the skills page | The allow-list                        |
| How many packets a tenant gets           | Platform admin    | `PATCH /api/admin/tiers/{tier}`                          | `tier_skill_quotas`                   |
| A skill's tier, enabled flag, model      | Platform admin    | `PATCH /api/admin/skills/{name}`                         | The `skills` row                      |
| A bundle's membership                    | Platform engineer | Edit `_bundles.yaml`, run the generator                  | The bundle index + the receiver seed  |
| The shared contract every skill inherits | Platform engineer | Edit `review/_contract.md`                               | The ConfigMap                         |

---

# Part 4 — Editing guide

## Add a skill

1. Write `apps/k8s/base/runner-config/skills/boop/review/<name>.md` with the frontmatter above.
2. Put it in exactly one bundle in `review/_bundles.yaml` (the generator rejects zero and two).
3. Its `question_kind` must equal its bundle's `question_kind`.
4. Run the generator:
   ```sh
   cd apps/runner && bun scripts/gen-skill-index.ts
   ```
5. Commit the regenerated artifacts — all six of them — in the same commit. A catalog edit without the re-seed fails the runner's drift test (`gen-skill-index.test.ts`), which re-parses every frontmatter and compares it to the generated index.
6. The receiver seeds the new row on its next boot (`SeedSkills`, idempotent). An existing skill's row is **not** overwritten — the admin API's PATCH is the way to change a live skill.

## Change a persona

Do not edit the fixture. `apps/receiver/personas/*.json` is a seed, and the seed never overwrites an existing row. To change a live voice, `PATCH /api/admin/personas/{id}` with the new `body`, `description`, or `tier_min`. The change is audited as `persona.<id>.update` with the old/new diff.

To change the _shape_ of a persona body (a new field the runner must render), you are changing the contract between the receiver and the runner: update `personaDoc` in `apps/receiver/internal/persona/assemble.go`, `renderPersonaDoc` in `apps/runner/src/lib/openrouter/prompt.ts`, and both sides' tests. The two renderers must not drift.

## Change the addendum

Adding a field to the addendum touches four places: the `Addendum` struct, `ValidateAddendum` (keys, limits), `applyAddendum` (where the value lands), and `persona/assemble_test.go`. The validation is the API's contract — the store's CHECK constraints are only a backstop.

## Add a bundle

Edit `review/_bundles.yaml` and run the generator. The bundle's `contract_kinds` must come from the closed vocabulary at the top of the file. A bundle whose skills mix question kinds fails the generator, not the review.

---

# See also

- [`docs/skills.md`](./docs/skills.md) — the skill catalog in depth: the orchestrator prompt, every skill, the bundles, the rule layer, and the editing flow.
- [`docs/product.md`](./docs/product.md) — the public voice contract: what a PR author sees.
- [`docs/runner.md`](./docs/runner.md) — the runner's stages, env vars, and prompt construction.
- [`docs/receiver.md`](./docs/receiver.md) — the receiver's API, config fields, and Job construction.
- [`docs/pricing.md`](./docs/pricing.md) — the four-tier ladder that gates both personas and skills.
- `apps/k8s/base/runner-config/skills/boop/` — the mounted catalog (source of truth for the skill bodies).
