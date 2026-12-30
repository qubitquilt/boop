// Skill index generator.
//
// Scans the review-skills directory (frontmatter-carrying .md
// files) and regenerates every downstream catalog in one run:
//
//   1. `src/lib/experts/skill_index.gen.ts` — the committed,
//      import-time catalog the runner uses. Metadata lives in
//      code (no fs at import, works under bun, node, and the
//      production container); the skill BODIES stay in the
//      runner-config ConfigMap and are read at runtime via
//      configSrc.
//   2. `apps/k8s/base/kustomization.yaml` — the
//      configMapGenerator `files` entries between the
//      generated markers (one per review-skill file).
//   3. `apps/receiver/internal/webhook/skillvolumes_gen.go` —
//      the ConfigMap KeyToPath items the Job template mounts
//      into the runner's skill directory.
//   4. `src/lib/experts/bundle_index.gen.ts` — the concern
//      bundles (BOOP-1369): the named groups of skills that
//      answer one question kind, read from
//      `review/_bundles.yaml`.
//   5. `apps/receiver/skills/bundle_seed.json` — the receiver's
//      bundle seed, from the same bundle definitions.
//
// Run after adding or editing a skill:
//   cd apps/runner && bun scripts/gen-skill-index.ts
//
// Files starting with "_" are shared fragments (e.g.
// _contract.md), not skills — they are excluded from the
// skill index but still land in the ConfigMap (the runner
// prepends the contract to every dispatched skill's system
// prompt). `_bundles.yaml` is the catalog's bundle
// definitions: it is not a skill and does not land in the
// ConfigMap.
//
// A test re-parses every .md file's frontmatter and fails CI if
// the generated index drifts from the directory.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { PR_TYPE_DEFAULT_POOLS } from "../src/lib/experts/pr_type_pools.ts";
import {
  buildBundles,
  parseBundleCatalog,
  renderBundleIndex,
  renderBundleSeed,
} from "../src/lib/experts/bundle_catalog.ts";
import { compareCodeUnit } from "../src/lib/strings.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const SKILL_DIR = join(
  REPO_ROOT,
  "apps",
  "k8s",
  "base",
  "runner-config",
  "skills",
  "boop",
  "review",
);
const OUT_TS = join(
  REPO_ROOT,
  "apps",
  "runner",
  "src",
  "lib",
  "experts",
  "skill_index.gen.ts",
);
const KUSTOMIZATION = join(REPO_ROOT, "apps", "k8s", "base", "kustomization.yaml");
const GO_OUT = join(
  REPO_ROOT,
  "apps",
  "receiver",
  "internal",
  "webhook",
  "skillvolumes_gen.go",
);
// BOOP-49 D3: the skill seed the receiver embeds. One
// source of truth — a catalog edit regenerates the index
// AND the seed; a catalog edit without a re-seed fails the
// seed's drift test.
const SEED_OUT = join(
  REPO_ROOT,
  "apps",
  "receiver",
  "skills",
  "skill_seed.json",
);
// BOOP-49: the pr_type_experts seed. Same one-source rule — the
// runner's static PR_TYPE_DEFAULT_POOLS is the source; this script
// emits the receiver's embedded fixture from it.
const PR_TYPE_SEED_OUT = join(
  REPO_ROOT,
  "apps",
  "receiver",
  "pr_type_experts",
  "pr_type_experts_seed.json",
);
// BOOP-1369: the concern bundles. The catalog's bundle
// definitions live beside the skill bodies
// (review/_bundles.yaml); this script emits the runner's bundle
// index and the receiver's bundle seed from them.
const BUNDLES_IN = join(SKILL_DIR, "_bundles.yaml");
const BUNDLE_INDEX_OUT = join(
  REPO_ROOT,
  "apps",
  "runner",
  "src",
  "lib",
  "experts",
  "bundle_index.gen.ts",
);
const BUNDLE_SEED_OUT = join(
  REPO_ROOT,
  "apps",
  "receiver",
  "skills",
  "bundle_seed.json",
);

// BOOP-1671: the risk tag a skill declares in frontmatter. A skill with
// `risk_tags: security` is a security-capable lens: the mechanical gate
// keeps it on diffs that touch a security-relevant path, without guessing
// from the skill's name or description.
const RISK_TAGS = new Set(["security"]);

type SkillIndexEntry = {
  name: string;
  description: string;
  effort: number;
  bucket: string;
  riskTags: string[];
  file: string;
  questionKind: string;
};

function parseFrontmatter(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return out;
  let key = "";
  for (const line of match[1].split("\n")) {
    // Continuation lines (description folded blocks) append to the
    // previous key.
    if (/^\s+\S/.test(line) && key) {
      out[key] += " " + line.trim();
      continue;
    }
    const kv = line.match(/^([a-zA-Z_-]+):(.*)$/);
    if (kv) {
      key = kv[1];
      out[key] = kv[2].trim().replace(/^["'>]+|["']$/g, "").trim();
    }
  }
  return out;
}

const files = readdirSync(SKILL_DIR)
  .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
  .sort(compareCodeUnit);

const index: SkillIndexEntry[] = [];
for (const file of files) {
  const raw = readFileSync(join(SKILL_DIR, file), "utf8");
  const fm = parseFrontmatter(raw);
  const name = fm.name || basename(file, ".md");
  const effort = Number(fm.effort ?? 1);
  const bucket = fm.bucket || "pattern";
  if (!fm.description) {
    throw new Error(`${file}: missing description in frontmatter`);
  }
  if (!Number.isFinite(effort) || effort < 1) {
    throw new Error(`${file}: effort must be a number >= 1`);
  }
  if (bucket !== "correctness" && bucket !== "pattern") {
    throw new Error(`${file}: bucket must be "correctness" or "pattern"`);
  }
  const riskTags = (fm.risk_tags ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  for (const tag of riskTags) {
    if (!RISK_TAGS.has(tag)) {
      throw new Error(`${file}: unknown risk_tag "${tag}"`);
    }
  }
  if (new Set(riskTags).size !== riskTags.length) {
    throw new Error(`${file}: duplicate risk_tags`);
  }
  // BOOP-1369: every skill answers one question kind. The kind
  // lives in the skill's own frontmatter, and the bundle check
  // compares it against the bundle that claims the skill — a
  // bundle cannot mix kinds.
  if (!fm.question_kind) {
    throw new Error(`${file}: missing question_kind in frontmatter`);
  }
  index.push({
    name,
    description: fm.description,
    effort,
    bucket,
    riskTags,
    file,
    questionKind: fm.question_kind,
  });
}

const names = index.map((s) => s.name);
if (new Set(names).size !== names.length) {
  throw new Error("duplicate skill names in frontmatter");
}

// --- BOOP-1369: the concern bundles ------------------------

// The catalog's bundle definitions live beside the skill bodies
// (review/_bundles.yaml). The build checks them against the skill
// catalog — a bundle that mixes question kinds, a skill that
// belongs to no bundle or to two, a bundle that names a skill the
// catalog does not have, a contract kind outside the vocabulary:
// each is a hard error, and the generator stops there.
//
// The check runs before anything is written, so a catalog that
// breaks a rule leaves the committed artifacts untouched.
//
// The two artifacts carry the same definitions: the runner's
// bundle index (read at import time) and the receiver's bundle
// seed (seeded into the bundle tables at boot).
const bundleCatalog = parseBundleCatalog(readFileSync(BUNDLES_IN, "utf8"));
const bundles = buildBundles(
  index.map((s) => ({ name: s.name, questionKind: s.questionKind })),
  bundleCatalog,
);

// Shared fragments ("_*.md") ride along in the ConfigMap but are
// not skills.
const allFiles = readdirSync(SKILL_DIR).filter((f) => f.endsWith(".md")).sort(compareCodeUnit);

// --- 1. TS index ---------------------------------------------------------

const tsBody = `// GENERATED by apps/runner/scripts/gen-skill-index.ts — do not edit.
// Source of truth: apps/k8s/base/runner-config/skills/boop/review/*.md
// Regenerate: cd apps/runner && bun scripts/gen-skill-index.ts

export type SkillIndexEntry = {
  name: string;
  description: string;
  effort: number;
  bucket: "correctness" | "pattern";
  riskTags: readonly string[];
  file: string;
};

export const SKILL_INDEX: SkillIndexEntry[] = [
${index
  .map(
    (s) =>
      `  { name: ${JSON.stringify(s.name)}, description: ${JSON.stringify(s.description)}, effort: ${s.effort}, bucket: ${JSON.stringify(s.bucket)}, riskTags: ${JSON.stringify(s.riskTags)}, file: ${JSON.stringify(s.file)} },`,
  )
  .join("\n")}
];
`;
writeFileSync(OUT_TS, tsBody);

// --- 2. kustomization entries --------------------------------------------

// ConfigMap keys are flat; the Job template's KeyToPath items
// remap each key into skills/boop/review/<file>. Keys:
// skill-boop-skill-<basename without .md>.
const kustomizeEntries = (prefix) =>
  allFiles
    .map(
      (f) =>
        `      - ${prefix}-${basename(f, ".md").replace(/_/g, "")}=runner-config/skills/boop/review/${f}`,
    )
    .join("\n");

const kust = readFileSync(KUSTOMIZATION, "utf8");
const KSTART = "      # BEGIN review-skills (generated)";
const KEND = "      # END review-skills (generated)";
const kBlock = `${KSTART}\n${kustomizeEntries("skill-boop-review")}\n${KEND}`;
let newKust;
if (kust.includes(KSTART)) {
  newKust = kust.replace(
    new RegExp(`${KSTART.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${KEND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    kBlock,
  );
} else {
  // First run: insert after the ste-polisher entry.
  const anchor = "      - skill-boop-agent-ste-polisher=runner-config/skills/boop/agents/ste-polisher.md";
  if (!kust.includes(anchor)) {
    throw new Error("kustomization.yaml: anchor entry not found; insert the generated block manually");
  }
  newKust = kust.replace(anchor, `${anchor}\n${kBlock}`);
}
writeFileSync(KUSTOMIZATION, newKust);

// --- 3. Go KeyToPath items ------------------------------------------------

const goEntries = allFiles
  .map(
    (f) =>
      `\t\t{Key: "skill-boop-review-${basename(f, ".md").replace(/_/g, "")}", Path: "skills/boop/review/${f}"},`,
  )
  .join("\n");

const goBody = `// GENERATED by apps/runner/scripts/gen-skill-index.ts — do not edit.
// Source of truth: apps/k8s/base/runner-config/skills/boop/review/*.md
// Regenerate: cd apps/runner && bun scripts/gen-skill-index.ts

package webhook

import corev1 "k8s.io/api/core/v1"

// boopSkillVolumeItems maps the runner-config ConfigMap keys for
// the review-skill catalog into the runner's skill directory.
// Appended to the Job template's ConfigMap Items alongside the
// static entries (SKILL.md, ste-polisher, persona).
var boopReviewSkillItems = []corev1.KeyToPath{
${goEntries}
}
`;
writeFileSync(GO_OUT, goBody);

// --- BOOP-49 D3: the receiver's skill seed ---------------

// The seed carries one row per catalog skill. The skill's
// markdown (frontmatter stripped) becomes the
// prompt_template's system_prompt seed; the DB row's body is
// admin-editable afterwards (ON CONFLICT DO NOTHING keeps a
// patched row across re-seeds).
const seed = index.map((s) => {
  const raw = readFileSync(join(SKILL_DIR, s.file), "utf8");
  const withoutFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---/, "").trim();
  return {
    name: s.name,
    display_name: s.name
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" "),
    description: s.description,
    bucket: s.bucket,
    effort: s.effort,
    file: s.file,
    prompt_template: {
      name: s.name,
      role: `You are the ${s.name} reviewer.`,
      system_prompt: withoutFrontmatter,
      output_schema: { findings: "array" },
      examples: [],
    },
    tier_min: "solo",
    max_concurrency: 4,
    enabled: true,
  };
});
writeFileSync(SEED_OUT, JSON.stringify({ skills: seed }, null, 2) + "\n");
console.log(`wrote skill_seed.json (${seed.length} skills)`);

// --- BOOP-49: the receiver's pr_type_experts seed ---------

// The runner's static PR_TYPE_DEFAULT_POOLS is the source; the
// receiver seeds its pr_type_experts table from this fixture at
// boot. The runner still keeps the static map as its fallback for
// a Job without BOOP_PR_TYPE_EXPERTS_JSON.
const prTypeSeed = {
  pr_type_experts: Object.entries(PR_TYPE_DEFAULT_POOLS).map(
    ([pr_type, skill_names]) => ({ pr_type, skill_names }),
  ),
};
writeFileSync(
  PR_TYPE_SEED_OUT,
  JSON.stringify(prTypeSeed, null, 2) + "\n",
);
console.log(
  `wrote pr_type_experts_seed.json (${prTypeSeed.pr_type_experts.length} pr types)`,
);

// --- BOOP-1369: the concern bundles ------------------------

// The bundle definitions were checked against the skill catalog
// above; this writes the two artifacts they produce. The index
// carries the contract-kind vocabulary with them, so the runner's
// code has the closed set as a type and not as a second copy of it.
writeFileSync(
  BUNDLE_INDEX_OUT,
  renderBundleIndex(bundleCatalog.contractKinds, bundles),
);
writeFileSync(BUNDLE_SEED_OUT, renderBundleSeed(bundles));
console.log(
  `wrote bundle_index.gen.ts and bundle_seed.json (${bundles.length} bundles: ${bundles.filter((b) => b.alwaysOn).length} always-on)`,
);

console.log(
  `wrote skill_index.gen.ts (${index.length} skills: ${index.filter((s) => s.bucket === "correctness").length} correctness, ${index.filter((s) => s.bucket === "pattern").length} pattern), kustomization.yaml (+${allFiles.length} review files), skillvolumes_gen.go`,
);
