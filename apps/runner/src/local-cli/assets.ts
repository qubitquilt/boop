// Skill-catalog resolution for source and standalone local-review runs.
//
// `bun run review` runs from the repository and can read the catalog
// directly. The compiled `boop-review` binary carries the same catalog
// as an embedded asset. Resolution checks both layouts and fails with
// the paths it tried instead of silently reviewing without the skill.

import fs from "node:fs/promises";
import path from "node:path";

export function skillSourceCandidates(moduleDir: string): string[] {
  return [
    path.join(moduleDir, "skills"),
    path.join(moduleDir, "base", "runner-config", "skills"),
    path.join(moduleDir, "k8s", "base", "runner-config", "skills"),
    path.resolve(moduleDir, "../../../k8s/base/runner-config/skills"),
    path.resolve(moduleDir, "../../k8s/base/runner-config/skills"),
    path.resolve(moduleDir, "../k8s/base/runner-config/skills"),
  ];
}

export async function resolveSkillSource(
  candidates: readonly string[],
): Promise<string> {
  const tried: string[] = [];
  for (const candidate of candidates) {
    tried.push(candidate);
    try {
      await fs.access(path.join(candidate, "boop", "SKILL.md"));
      return candidate;
    } catch {
      // Try the next layout.
    }
  }
  throw new Error(
    `embedded skill catalog not found; tried:\n${tried.map((p) => `  ${p}`).join("\n")}`,
  );
}
