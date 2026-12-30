// `boop rules check <file> [--rules-dir DIR]`
//
// Reuses the runner's own rule catalog loader and matcher
// (`apps/runner/src/lib/rules/rules.ts`) so the output matches the
// review pipeline byte-for-byte. Searches --rules-dir, BOOP_RULES_DIR,
// the enclosing repo checkout, and finally the bundled skill catalog.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { fileURLToPath } from "node:url";

import { loadRuleCatalog, resolveRules } from "../lib/rules/rules.ts";
import { resolveSkillSource, skillSourceCandidates } from "../local-cli/assets.ts";

export const DEFAULT_RULES_DIR_RELATIVE = path.join(
  "apps",
  "k8s",
  "base",
  "runner-config",
  "skills",
  "boop",
  "rules",
);

export interface RuleCheckResult {
  file: string;
  language: string;
  rule: string;
  globs: string[];
  catalog: string;
}

export function findRulesDir(startDir: string): string | null {
  let cur = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cur, DEFAULT_RULES_DIR_RELATIVE);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export async function resolveRulesDir(
  flagValue?: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): Promise<string | null> {
  if (flagValue) return path.resolve(flagValue);
  if (env.BOOP_RULES_DIR) return path.resolve(env.BOOP_RULES_DIR);
  const found = findRulesDir(cwd);
  if (found) return found;
  // Standalone fallback: bundled skill catalog inside the compiled binary.
  try {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const skillSrc = await resolveSkillSource(skillSourceCandidates(moduleDir));
    const bundledRules = path.join(skillSrc, "boop", "rules");
    if (fs.existsSync(bundledRules)) return bundledRules;
  } catch {
    // No bundled catalog available.
  }
  return null;
}

export async function checkFileRule(
  dir: string,
  filePath: string,
): Promise<RuleCheckResult> {
  const fsAdapter = {
    readFile: (p: string, encoding?: string) =>
      fsp.readFile(p, encoding ? (encoding as BufferEncoding) : "utf8"),
    readdir: (p: string) => fsp.readdir(p),
  };
  const catalog = await loadRuleCatalog(fsAdapter, dir);
  if (catalog.files.length === 0) {
    throw new Error(`boop rules check: no rule files in ${dir}`);
  }
  const normalized = filePath.replace(/\\/g, "/");
  const bindings = resolveRules(catalog, [normalized]);
  const binding = bindings[0];
  if (!binding) {
    return {
      file: filePath,
      language: "(none)",
      rule: "(none)",
      globs: [],
      catalog: dir,
    };
  }
  const ruleFile = catalog.files.find((f) => f.source === binding.source);
  return {
    file: filePath,
    language: binding.language || binding.source.replace(/\.md$/, ""),
    rule: binding.source,
    globs: ruleFile?.globs ?? [],
    catalog: dir,
  };
}
