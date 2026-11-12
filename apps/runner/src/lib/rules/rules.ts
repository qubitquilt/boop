// BOOP-305: the per-language rule layer.
//
// The 30-skill catalog is language-agnostic: every lens applies the
// same checklist to a Go file and a TypeScript file. This module is
// the layer that knows a language.
//
// The shape:
//
//   - The rules live in their own directory beside the skill
//     catalog (`skills/boop/rules/<language>.md`), one markdown file
//     per language, each with frontmatter naming the language and
//     the globs that select it.
//   - The rules are NOT skills. A skill is a lens the model
//     dispatches — its own effort bucket, its own prompt. A rule is
//     a checklist merged into a lens's prompt when the file it
//     reviews is written in that language. Making them one thing
//     would grow the skill index with entries that are not lenses.
//   - Nothing here is generated. The rule directory is read at
//     runtime from the ConfigMap mount, the same contract the skill
//     bodies use, so `skill_index.gen.ts` and `skillvolumes_gen.go`
//     stay untouched.
//
// The merge order is pinned by rules.test.ts: the system layer (the
// skill contract and the skill's own checklist) applies first, and
// the per-file language layer merges over it.
//
// The CLI's `boop rules check` resolves the same catalog from the
// same directory, so the two agree by construction as long as the
// matcher agrees. The matcher's agreement is pinned by
// rules/_resolution.json, which both suites read.

import path from "node:path";
import { matchGlobs } from "../selection.ts";
import { parseFrontmatter } from "../prompt_parts.ts";
import type { FsLike, LogFn } from "../../types.ts";

/** The rules directory under the boop skill mount (configSrc/skills/boop/). */
export const RULES_DIR = "rules";

/** How many scoped paths a rule block names before it summarizes. */
export const RULE_BLOCK_MAX_PATHS = 12;

/** One rule file: the language it covers, the globs that select it, and its body. */
export type RuleFile = {
  /** The language the rules apply to — "typescript", "go", and so on. */
  language: string;
  /** The globs that select this file's rules, in declaration order. */
  globs: string[];
  /** The rule body, frontmatter stripped. */
  body: string;
  /** The file's name inside the rules directory — the rule's source. */
  source: string;
};

/** Every rule file the runner loaded, ordered by language. */
export type RuleCatalog = {
  files: RuleFile[];
};

/**
 * A rule file bound to the scoped paths it won.
 *
 * "Won" is the resolution rule: for each path, the first rule file
 * whose globs match it takes that path. A path that matches nothing
 * is simply unreviewed by the rule layer.
 */
export type RuleBinding = {
  /** The language the rules apply to. */
  language: string;
  /** The rule file's name inside the rules directory. */
  source: string;
  /** The rule body. */
  body: string;
  /** The scoped paths this rule file won, sorted. */
  paths: string[];
};

/**
 * splitGlobs splits the frontmatter's comma-separated globs.
 *
 * The split is brace-aware: a comma inside `{a,b}` belongs to the
 * alternation, not to the list. The matcher understands braces, so a
 * frontmatter that carried one has to survive the parse whole — a
 * bare split would break it into two globs that match nothing.
 */
function splitGlobs(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  out.push(raw.slice(start));
  return out.map((g) => g.trim()).filter(Boolean);
}

/**
 * parseRuleFile reads one rule file.
 *
 * Returns null when the file is not a rule: no language, no globs,
 * or a body that is only frontmatter. A malformed rule file is
 * skipped, not fatal — one bad file must not cost the whole layer.
 */
export function parseRuleFile(source: string, raw: string): RuleFile | null {
  const { data, body } = parseFrontmatter(raw);
  const language = (data.language || "").trim();
  const globs = splitGlobs(data.globs || "");
  if (!language || globs.length === 0) return null;
  const text = body.trim();
  if (!text) return null;
  return { language, globs, body: text, source };
}

/**
 * loadRuleCatalog reads every rule file in the rules directory.
 *
 * Never throws: a missing directory, an unreadable file, or a file
 * that is not a rule contributes nothing. The layer is an
 * enhancement to a lens's prompt; it can never fail a review.
 */
export async function loadRuleCatalog(
  fs: Pick<FsLike, "readFile"> & Partial<Pick<FsLike, "readdir">>,
  rulesDir: string,
  log?: LogFn,
): Promise<RuleCatalog> {
  const files: RuleFile[] = [];
  let names: string[] = [];
  // A fs seam without readdir cannot list the directory. Fail soft
  // like every other failure here, but SAY so: a silent empty
  // catalog would log "no rule files; the rule layer is inert"
  // downstream while the mount holds rule files.
  if (typeof fs.readdir !== "function") {
    log?.("rules", "no readdir in the fs seam; the rule layer is inert", {
      dir: rulesDir,
    });
    return { files };
  }
  try {
    names = await fs.readdir(rulesDir);
  } catch (err) {
    log?.("rules", "rules directory unreadable; the rule layer is inert", {
      dir: rulesDir,
      err: String(err instanceof Error ? err.message : err).slice(0, 200),
    });
    return { files };
  }
  for (const name of names.filter((n) => n.endsWith(".md")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    try {
      const raw = await fs.readFile(path.join(rulesDir, name), "utf8");
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      const rule = parseRuleFile(name, text);
      if (!rule) {
        log?.("rules", "rule file skipped (no language or globs)", { file: name });
        continue;
      }
      files.push(rule);
    } catch (err) {
      log?.("rules", "rule file unreadable; skipped", {
        file: name,
        err: String(err instanceof Error ? err.message : err).slice(0, 200),
      });
    }
  }
  // The catalog order is the resolution order: the first matching
  // rule file wins a path. Sorting by language makes that order
  // stable across runs and across the two implementations that read
  // the same directory. The comparison is byte order, not locale
  // order, so the Go port in apps/cli/internal/rules sorts the same
  // way.
  files.sort((a, b) => (a.language < b.language ? -1 : a.language > b.language ? 1 : 0));
  return { files };
}

/**
 * resolveRules binds each rule file to the scoped paths it won.
 *
 * For every path, the first rule file whose globs match it takes
 * that path. A rule file that won no path contributes nothing.
 *
 * The bindings come back in catalog order — the order the rule files
 * are declared in — so the merged prompt does not depend on the order
 * the paths happened to arrive in.
 */
export function resolveRules(
  catalog: RuleCatalog,
  paths: readonly string[],
): RuleBinding[] {
  const won = new Map<string, string[]>();
  for (const p of paths) {
    if (!p) continue;
    const winner = catalog.files.find((f) => matchGlobs(p, f.globs) !== null);
    if (!winner) continue;
    const list = won.get(winner.source);
    if (list) list.push(p);
    else won.set(winner.source, [p]);
  }
  return catalog.files
    .filter((f) => won.has(f.source))
    .map((f) => ({
      language: f.language,
      source: f.source,
      body: f.body,
      paths: [...won.get(f.source)!].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    }));
}

/**
 * selectRuleBindings narrows the run's bindings to one expert pass's
 * scope.
 *
 * A chunked review hands each expert a subset of the run's files, so
 * an expert whose chunk holds no Python must not carry the Python
 * checklist. An empty scope means "no scope" — the whole run is in
 * play, and every binding applies.
 */
export function selectRuleBindings(
  bindings: readonly RuleBinding[] | undefined,
  scope: readonly string[] | undefined,
): RuleBinding[] {
  if (!bindings || bindings.length === 0) return [];
  if (!scope || scope.length === 0) return [...bindings];
  const inScope = new Set(scope);
  return bindings
    .map((b) => ({ ...b, paths: b.paths.filter((p) => inScope.has(p)) }))
    .filter((b) => b.paths.length > 0);
}

/**
 * renderRuleBlock builds the prompt block the language layer merges
 * into a lens's system prompt.
 *
 * The block names the files each checklist applies to, so an expert
 * reading a mixed-language chunk knows which checklist belongs to
 * which file. Empty when nothing matched.
 */
export function renderRuleBlock(bindings: readonly RuleBinding[]): string {
  if (bindings.length === 0) return "";
  const lines: string[] = [
    "## Language rules (BOOP-305)",
    "",
    "Each checklist below applies to the files listed with it. Apply the",
    "checklist for a file when you review that file, and do not carry one",
    "file's checklist over to another.",
    "",
  ];
  for (const b of bindings) {
    const shown = b.paths.slice(0, RULE_BLOCK_MAX_PATHS);
    const rest = b.paths.length - shown.length;
    const scope = rest > 0 ? `${shown.join(", ")} (+${rest} more)` : shown.join(", ");
    lines.push(`### ${b.language} — ${scope}`, "", b.body, "");
  }
  return lines.join("\n");
}
