import { z } from "zod";

/**
 * BOOP-282 D2: client-side mirrors of the receiver's
 * internal/tenantconfig validators — one-for-one, so a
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
      closing_emotes: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});
export type PersonaDoc = z.infer<typeof personaSchema>;

/**
 * BOOP-291: the tenant persona_addendum — the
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

export const customSkillsSchema = z.array(
  z.object({
    name: z.string().trim().min(1, "name is required"),
    prompt: z.string().optional(),
    skill_set: z.array(z.string().min(1)).optional(),
  }),
);
export type CustomSkillsDoc = z.infer<typeof customSkillsSchema>;

/** The stage rows the models screen renders (BOOP-282 D6). */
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
