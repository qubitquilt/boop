// Skill registry.
//
// Single source of truth for the review-skill catalog. Replaces
// the static expert/lens maps (RF-008): the catalog is now dozens
// of narrow skills, one markdown file each under
// `skills/boop/review/<name>.md`, with frontmatter metadata
// (description, effort, bucket).
//
// Metadata comes from the generated index
// (`skill_index.gen.ts`, written by
// `apps/runner/scripts/gen-skill-index.ts`) so the catalog is
// import-time data — no fs, works under bun, node, and the
// production container. The skill BODIES live in the
// runner-config ConfigMap (`<configSrc>/skills/boop/review/`)
// and are read at runtime, same contract as the old lens files.
//
// Files starting with "_" (e.g. `_contract.md`) are shared
// fragments, not skills. `_contract.md` is the shared review
// contract (tiers, voice, ID scheme) prepended to every
// dispatched skill's system prompt.
//
// Selection model: the classifier sees the full menu (one line
// per skill) and ranks skills most-important-first; the
// dispatcher takes the top MAX_DISPATCH_SKILLS entries. Effort
// is metadata for the menu and the per-skill brief emphasis —
// it does not gate selection.

import {
  SKILL_INDEX,
  type SkillIndexEntry,
} from "./skill_index.gen.ts";

export const MAX_DISPATCH_SKILLS = 3;

export type SkillInfo = {
  description: string;
  effort: number;
  bucket: "correctness" | "pattern";
  file: string;
};

// SKILLS: name → metadata. Built from the generated index at
// import time.
export const SKILLS: Record<string, SkillInfo> = Object.fromEntries(
  SKILL_INDEX.map((s: SkillIndexEntry) => [
    s.name,
    {
      description: s.description,
      effort: s.effort,
      bucket: s.bucket,
      file: s.file,
    } satisfies SkillInfo,
  ]),
);

// SKILL_NAMES: the closed vocabulary the classifier may rank.
export const SKILL_NAMES: readonly string[] = SKILL_INDEX.map((s) => s.name);

// REVIEW_SKILL_DIR: the catalog directory under the boop skill
// mount (configSrc/skills/boop/).
export const REVIEW_SKILL_DIR = "review";

// skillFile: name → markdown path relative to the boop skill
// mount (e.g. "review/silent-fallbacks.md").
export function skillFile(name: string): string | null {
  const file = SKILLS[name]?.file ?? null;
  return file ? `${REVIEW_SKILL_DIR}/${file}` : null;
}

// SHARED_CONTRACT: the shared review contract prepended to every
// dispatched skill's system prompt. Lives in the ConfigMap so
// operators can edit it without a runner image rebuild.
export const SHARED_CONTRACT_FILE = "_contract.md";
export const SHARED_CONTRACT_MOUNT = "review/_contract.md";

// skillsForBucket: the skill names in a status-checklist bucket,
// sorted for stable rendering.
export function skillsForBucket(bucket: "correctness" | "pattern"): string[] {
  return SKILL_INDEX
    .filter((s) => s.bucket === bucket)
    .map((s) => s.name)
    .sort();
}
