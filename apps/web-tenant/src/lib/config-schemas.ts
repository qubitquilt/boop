import { z } from "zod";

/**
 * BOOP-39 D2: client-side mirrors of the receiver's
 * internal/tenantconfig validators: one-for-one, so a
 * doc that passes zod here passes the Go validator and a
 * server 422 is a genuine surprise (a drift, not a form
 * bug). The Go validators are the source of truth; the
 * spec's FieldDocument keeps the wire honest. Any
 * validator change is a spec change first (drift gate).
 *
 * Mirrored from apps/receiver/internal/tenantconfig:
 *   persona.go (validatePersona), fields.go (the rest),
 *   schema.go (field kinds + the strict "no extra keys"
 *   posture).
 */

export const personaSchema = z.strictObject({
  name: z.string().trim().min(1, "name is required"),
  voice: z.string().optional(),
  signature: z.string().optional(),
  vocabulary: z.array(z.string().min(1, "vocabulary entries cannot be empty")).optional(),
  sample_lines: z
    .strictObject({
      tldr_openers: z.array(z.string().min(1)).optional(),
      praise_openers: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});
export type PersonaDoc = z.infer<typeof personaSchema>;

/**
 * BOOP-48: the tenant persona_addendum, the
 * organization-specific layer. Mirrors the receiver's
 * persona.ValidateAddendum (caps + slider ranges).
 */
export const personaAddendumSchema = z
  .object({
    vocabulary_overrides: z
      .array(z.object({ from: z.string().trim().min(1), to: z.string().trim().min(1) }))
      .max(200)
      .optional(),
    forbidden_terms: z.array(z.string().trim().min(1)).max(200).optional(),
    forbidden_behaviors: z.array(z.string().trim().min(1)).max(200).optional(),
    tone_sliders: z
      .object({
        humor: z.number().int().min(0).max(2).optional(),
        formality: z.number().int().min(-2).max(2).optional(),
        verbosity: z.number().int().min(-2).max(2).optional(),
      })
      .optional(),
    naming_conventions: z.string().optional(),
    notes: z.string().max(2000, "notes are capped at 2000 chars").optional(),
  })
  .strict();
export type PersonaAddendumDoc = z.infer<typeof personaAddendumSchema>;

export const modelsSchema = z
  .array(
    z.object({
      stage: z.string().trim().min(1, "stage is required"),
      model: z.string().trim().min(1).optional(),
      temperature: z.number().min(0).max(2).optional(),
      max_tokens: z.number().int().positive().optional(),
    }),
  )
  .refine((rows) => new Set(rows.map((r) => r.stage)).size === rows.length, {
    message: "each stage may appear at most once",
  });
export type ModelsDoc = z.infer<typeof modelsSchema>;

/**
 * One stage row as the models screen edits it: the screen's `rows`
 * state, keyed by stage. BOOP-478 review: this type lives beside
 * `modelsSchema` because `modelsDocFromRows` is what the schema
 * validates — a page-level revert to stage names read from another
 * source cannot bypass it.
 */
export type ModelRowState = {
  model: string;
  temperature?: number;
  maxTokens?: number;
};

/**
 * Builds the `models` document from the screen's row state. Empty rows
 * drop out — a stage with nothing set inherits the runner default.
 */
export function modelsDocFromRows(
  rows: Record<string, ModelRowState>,
): ModelsDoc {
  return Object.entries(rows)
    .filter(
      ([, r]) =>
        r.model || r.temperature !== undefined || r.maxTokens !== undefined,
    )
    .map(([stage, r]) => ({
      stage,
      ...(r.model ? { model: r.model } : {}),
      ...(r.temperature !== undefined && r.temperature !== 0
        ? { temperature: r.temperature }
        : {}),
      ...(r.maxTokens ? { max_tokens: r.maxTokens } : {}),
    }));
}

export const defaultSkillSetSchema = z.array(z.string().min(1));
export type DefaultSkillSetDoc = z.infer<typeof defaultSkillSetSchema>;

export const budgetSchema = z.strictObject({
  monthly_usd_cap: z.number().min(0).optional(),
  period_start: z.string().min(1).optional(),
  alert_threshold_pct: z.number().min(0).max(100).optional(),
  on_cap_behavior: z.enum(["pause", "continue", "continue_bill_overage"]).optional(),
});
export type BudgetDoc = z.infer<typeof budgetSchema>;

export const runnerImageSchema = z.strictObject({
  repository: z.string().optional(),
  tag: z.string().min(1).optional(),
  digest: z.string().optional(),
});
export type RunnerImageDoc = z.infer<typeof runnerImageSchema>;

export const runnerResourcesSchema = z.strictObject({
  cpu_request: z.string().optional(),
  cpu_limit: z.string().optional(),
  memory_request: z.string().optional(),
  memory_limit: z.string().optional(),
  active_deadline_seconds: z.number().int().positive().optional(),
  per_stage_timeouts: z.record(z.string(), z.number()).optional(),
});
export type RunnerResourcesDoc = z.infer<typeof runnerResourcesSchema>;

/**
 * BOOP-341: the tenant-authored "custom lens" surface.
 *
 * Naming note: the two nouns are deliberate, not drift, and the type
 * names are now consistent with each other: `CustomLens` is one entry
 * and `CustomLensDoc` is the document (the array) the settings page
 * PATCHes, the same `<Thing>` / `<Thing>Doc` pairing `PersonaDoc` and
 * friends already use above.
 *
 * The only surviving `skills` spelling is the wire field and DB column
 * `custom_skills`, which cannot be renamed without breaking every
 * stored tenant. `customLensListSchema` validates that document, so
 * the *validation* is named for what it validates (a list of lenses)
 * while the *field* keeps its historical name. `docs/receiver.md`
 * states the same mapping on the receiver side.
 */

/** Mirrors tenantconfig.MaxCustomLenses. */
export const MAX_CUSTOM_LENSES = 25;
/** Mirrors tenantconfig.MaxCustomLensNameChars. */
export const MAX_CUSTOM_LENS_NAME_CHARS = 64;

/**
 * Counts Unicode code points. `.max()` on a zod string counts
 * UTF-16 code units, and the receiver's cap uses
 * utf8.RuneCountInString: for a name with any non-BMP or CJK
 * character those disagree, so a name the console accepted would
 * 422 at the receiver. Counting code points matches the Go side
 * exactly.
 */
function codePoints(s: string): number {
  return [...s].length;
}

/**
 * BOOP-341: one tenant-authored review lens. Mirrors the
 * receiver's validateCustomSkills entry-for-entry. `prompt` is
 * required because the runner skips a prompt-less entry: a lens
 * without one saved with a 200 and never dispatched. `strict()`
 * is the posture every other object field takes in the receiver,
 * and `skill_set` (accepted since BOOP-30, read by nothing) is
 * gone with it.
 *
 * The name is trimmed here so the console never sends padding the
 * receiver would reject: the receiver requires a stored name to
 * equal its trimmed form, because the name is the dispatch key
 * and the `lens` telemetry value.
 *
 * `model` / `temperature` are the v2 first-class per-lens
 * overrides. They win over the tenant's `models` document for
 * this lens, which stays the fallback.
 */
export const customLensSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "name is required")
      .refine((s) => codePoints(s) <= MAX_CUSTOM_LENS_NAME_CHARS, {
        message: `name is capped at ${MAX_CUSTOM_LENS_NAME_CHARS} chars`,
      }),
    prompt: z
      .string()
      .refine((s) => s.trim() !== "", {
        message: "prompt is required: without one the lens never runs",
      }),
    model: z.string().trim().min(1, "model cannot be blank").optional(),
    temperature: z
      .number()
      .min(0, "temperature cannot be below 0")
      .max(2, "temperature cannot be above 2")
      .optional(),
  })
  .strict();

export const customLensListSchema = z
  .array(customLensSchema)
  .max(MAX_CUSTOM_LENSES, `at most ${MAX_CUSTOM_LENSES} lenses`)
  .refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length, {
    message: "each lens name may appear at most once",
  });
export type CustomLens = z.infer<typeof customLensSchema>;
export type CustomLensDoc = z.infer<typeof customLensListSchema>;

/** The stage rows the models screen renders (BOOP-39 D6). */
export const MODEL_STAGES = [
  "walkthrough",
  "classify",
  "experts:code-quality",
  "experts:correctness",
  "experts:architecture",
  "experts:deep",
  "narrate",
  "ste-polisher",
] as const;

/** onCapBehaviorLabels renders the enum for the budget select. */
export const ON_CAP_BEHAVIORS = ["pause", "continue", "continue_bill_overage"] as const;
