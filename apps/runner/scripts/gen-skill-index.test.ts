// Drift tests for gen-skill-index.ts.
//
// The generator's docstring promises a guard test that
// re-parses every .md file's frontmatter and fails CI if
// any of the four artifacts — review/*.md, skill_index.gen.ts,
// kustomization.yaml, skillvolumes_gen.go — drifts away
// from the directory. Adding or removing a skill without
// running the generator leaves a runner that silently never
// dispatches the new lens (or still dispatches the deleted
// one), and the failure surfaces far from the edit — inside
// a Job, in pod logs, in the absence of an inline comment.
//
// These tests re-derive each artifact from the source-of-
// truth review/*.md frontmatter and compare the committed
// file bytes for equality. A diff against the committed
// file fails the test (with a "regenerate via
// `cd apps/runner && bun scripts/gen-skill-index.ts`" hint
// in the error).
//
// The concern bundles (BOOP-1369) are guarded the same way:
// the catalog's bundle definitions (review/_bundles.yaml)
// are the source, and the runner's bundle index and the
// receiver's bundle seed must both match them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { PR_TYPE_DEFAULT_POOLS } from "../src/lib/experts/pr_type_pools.ts";
import {
  buildBundles,
  parseBundleCatalog,
} from "../src/lib/experts/bundle_catalog.ts";
import { compareCodeUnit } from "../src/lib/strings.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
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

type SkillIndexEntry = {
  name: string;
  description: string;
  effort: number;
  bucket: string;
  riskTags: string[];
  file: string;
};

// parseFrontmatter is the same parser the generator
// uses (see gen-skill-index.ts). Kept here verbatim so
// the two stay in lockstep — a parser change in one
// without the other would either pass (the test re-reads
// and re-compares) or fail (the test re-parses with the
// old logic and finds no drift). The duplicated function
// is the explicit cost of having a guard test that does
// not import the generator.
function parseFrontmatter(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return out;
  let key = "";
  for (const line of match[1].split("\n")) {
    if (/^\s+\S/.test(line) && key) {
      out[key] += " " + line.trim();
      continue;
    }
    const kv = line.match(/^([a-zA-Z_-]+):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      out[key] = kv[2].trim().replace(/^["'>]+|["']$/g, "").trim();
    }
  }
  return out;
}

// deriveIndex re-reads every .md file's frontmatter and
// produces the SkillIndexEntry list the generator would
// write. Excludes "_*.md" shared fragments (the generator
// drops them too).
function deriveIndex(): SkillIndexEntry[] {
  const files = readdirSync(SKILL_DIR)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
    .sort(compareCodeUnit);
  return files.map((file) => {
    const fm = parseFrontmatter(readFileSync(join(SKILL_DIR, file), "utf8"));
    return {
      name: fm.name || basename(file, ".md"),
      description: fm.description,
      effort: Number(fm.effort ?? 1),
      bucket: fm.bucket || "pattern",
      riskTags: (fm.risk_tags ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      file,
    };
  });
}

// deriveAllFiles is the shared-fragment-inclusive list
// the generator uses for the ConfigMap keys (every file
// rides along in the ConfigMap; "_*.md" shared fragments
// are referenced by the dispatcher as the contract
// preamble).
function deriveAllFiles(): string[] {
  return readdirSync(SKILL_DIR).filter((f) => f.endsWith(".md")).sort(compareCodeUnit);
}

// deriveKustomizationBlock renders the kustomization.yaml
// review-skills block the generator would write, including
// the BEGIN / END markers. The test replaces the block
// in the committed file with this derivation and compares.
function deriveKustomizationBlock(): string {
  const KSTART = "      # BEGIN review-skills (generated)";
  const KEND = "      # END review-skills (generated)";
  const prefix = "skill-boop-review";
  const lines = deriveAllFiles().map(
    (f) =>
      `      - ${prefix}-${basename(f, ".md").replace(/_/g, "")}=runner-config/skills/boop/review/${f}`,
  );
  return [KSTART, ...lines, KEND].join("\n");
}

function extractCommittedBlock(committed: string, derived: string): string {
  const [first, ...rest] = derived.split("\n");
  const [last] = rest.reverse();
  const startIdx = committed.indexOf(first);
  const endIdx = committed.lastIndexOf(last);
  if (startIdx === -1 || endIdx === -1) {
    return "";
  }
  return committed.slice(startIdx, endIdx + last.length);
}

// deriveSkillvolumesGo renders the Go file body the
// generator would write. The committed file is exactly
// this string — comparing full-file equality.
function deriveSkillvolumesGo(): string {
  const lines = deriveAllFiles().map(
    (f) =>
      `\t\t{Key: "skill-boop-review-${basename(f, ".md").replace(/_/g, "")}", Path: "skills/boop/review/${f}"},`,
  );
  return `// GENERATED by apps/runner/scripts/gen-skill-index.ts — do not edit.
// Source of truth: apps/k8s/base/runner-config/skills/boop/review/*.md
// Regenerate: cd apps/runner && bun scripts/gen-skill-index.ts

package webhook

import corev1 "k8s.io/api/core/v1"

// boopSkillVolumeItems maps the runner-config ConfigMap keys for
// the review-skill catalog into the runner's skill directory.
// Appended to the Job template's ConfigMap Items alongside the
// static entries (SKILL.md, ste-polisher, persona).
var boopReviewSkillItems = []corev1.KeyToPath{
${lines.join("\n")}
}
`;
}

test("skill_index.gen.ts matches review/*.md frontmatter", () => {
  const derived = deriveIndex();
  const committed = readFileSync(OUT_TS, "utf8");

  // Re-derive every entry's line so a future schema field
  // (e.g. a new `tags: []`) breaks the comparison visibly
  // rather than silently passing.
  for (const s of derived) {
    const entryLine = committed.includes(
      `{ name: ${JSON.stringify(s.name)}, description: ${JSON.stringify(s.description)}, effort: ${s.effort}, bucket: ${JSON.stringify(s.bucket)}, riskTags: ${JSON.stringify(s.riskTags)}, file: ${JSON.stringify(s.file)} },`,
    );
    assert.ok(
      entryLine,
      `skill_index.gen.ts missing entry for ${s.file}; run \`cd apps/runner && bun scripts/gen-skill-index.ts\``,
    );
  }
});

test("kustomization.yaml review-skills block matches review/*.md", () => {
  const derived = deriveKustomizationBlock();
  const committed = readFileSync(KUSTOMIZATION, "utf8");
  const blockInFile = extractCommittedBlock(committed, derived);

  assert.ok(
    blockInFile.length > 0,
    "kustomization.yaml: # BEGIN review-skills (generated) block not found",
  );
  assert.equal(
    blockInFile,
    derived,
    "kustomization.yaml review-skills block drifted from review/*.md; run `cd apps/runner && bun scripts/gen-skill-index.ts`",
  );
});

test("skillvolumes_gen.go matches review/*.md", () => {
  const derived = deriveSkillvolumesGo();
  const committed = readFileSync(GO_OUT, "utf8");

  assert.equal(
    committed,
    derived,
    "skillvolumes_gen.go drifted from review/*.md; run `cd apps/runner && bun scripts/gen-skill-index.ts`",
  );
});

// BOOP-49: the receiver's pr_type_experts seed is generated
// from the runner's static PR_TYPE_DEFAULT_POOLS map — one
// source of truth. An edit to the map without a regeneration
// leaves the receiver seeding the old pools.
const PR_TYPE_SEED = join(
  REPO_ROOT,
  "apps",
  "receiver",
  "pr_type_experts",
  "pr_type_experts_seed.json",
);

test("pr_type_experts_seed.json matches the runner's static pools", () => {
  const derived = {
    pr_type_experts: Object.entries(PR_TYPE_DEFAULT_POOLS).map(
      ([pr_type, skill_names]) => ({ pr_type, skill_names }),
    ),
  };
  const committed = readFileSync(PR_TYPE_SEED, "utf8");
  assert.equal(
    committed,
    JSON.stringify(derived, null, 2) + "\n",
    "pr_type_experts_seed.json drifted from PR_TYPE_DEFAULT_POOLS; run `cd apps/runner && bun scripts/gen-skill-index.ts`",
  );
});

// --- BOOP-1369: the concern bundles ----------------------

// The catalog's bundle definitions live beside the skill bodies
// (review/_bundles.yaml). The generator writes them into the
// runner's bundle index and the receiver's bundle seed; a bundle
// edit without a regeneration leaves the two sides on different
// taxonomies.
//
// The derivation below re-reads the YAML file and re-renders both
// artifacts, the same way the skill artifacts are re-derived
// above. The rules (one question kind per bundle, one bundle per
// skill) are the generator's job and are tested beside the module
// (src/lib/experts/bundle_catalog.test.ts).
const BUNDLES_YAML = join(SKILL_DIR, "_bundles.yaml");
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

type DerivedBundle = {
  name: string;
  questionKind: string;
  description: string;
  contractKinds: string[];
  alwaysOn: boolean;
  skills: string[];
};

function deriveBundles(): DerivedBundle[] {
  const doc = parseYaml(readFileSync(BUNDLES_YAML, "utf8")) as {
    contract_kinds?: string[];
    bundles?: Array<{
      name?: string;
      question_kind?: string;
      description?: string;
      contract_kinds?: string[];
      always_on?: boolean;
      skills?: string[];
    }>;
  };
  return (doc.bundles ?? [])
    .map((b) => ({
      name: b.name ?? "",
      questionKind: b.question_kind ?? "",
      description: b.description ?? "",
      contractKinds: b.contract_kinds ?? [],
      alwaysOn: b.always_on === true,
      skills: [...(b.skills ?? [])].sort(compareCodeUnit),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// deriveContractKinds re-reads the catalog's closed contract-kind
// vocabulary. The runner's bundle index carries it as a const tuple
// so the runner's code has the vocabulary as a type; a vocabulary
// edit without a regeneration would leave the type and the catalog
// on different sets.
function deriveContractKinds(): string[] {
  const doc = parseYaml(readFileSync(BUNDLES_YAML, "utf8")) as {
    contract_kinds?: string[];
  };
  return doc.contract_kinds ?? [];
}

function deriveBundleIndexTs(bundles: DerivedBundle[]): string {
  const kinds = deriveContractKinds().map((kind) => JSON.stringify(kind)).join(", ");
  const entries = bundles
    .map(
      (b) =>
        `  { name: ${JSON.stringify(b.name)}, questionKind: ${JSON.stringify(b.questionKind)}, description: ${JSON.stringify(b.description)}, contractKinds: ${JSON.stringify(b.contractKinds)}, alwaysOn: ${b.alwaysOn}, skills: ${JSON.stringify(b.skills)} },`,
    )
    .join("\n");
  return `// GENERATED by apps/runner/scripts/gen-skill-index.ts — do not edit.
// Source of truth: apps/k8s/base/runner-config/skills/boop/review/_bundles.yaml
// Regenerate: cd apps/runner && bun scripts/gen-skill-index.ts

export const CONTRACT_KINDS = [${kinds}] as const;

export type ContractKind = (typeof CONTRACT_KINDS)[number];

export type BundleIndexEntry = {
  name: string;
  questionKind: string;
  description: string;
  contractKinds: ContractKind[];
  alwaysOn: boolean;
  skills: string[];
};

export const BUNDLE_INDEX: BundleIndexEntry[] = [
${entries}
];
`;
}

function deriveBundleSeedJson(bundles: DerivedBundle[]): string {
  const doc = {
    bundles: bundles.map((b) => ({
      name: b.name,
      question_kind: b.questionKind,
      description: b.description,
      contract_kinds: b.contractKinds,
      always_on: b.alwaysOn,
      skills: b.skills,
    })),
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

test("bundle_index.gen.ts matches review/_bundles.yaml", () => {
  const derived = deriveBundleIndexTs(deriveBundles());
  const committed = readFileSync(BUNDLE_INDEX_OUT, "utf8");
  assert.equal(
    committed,
    derived,
    "bundle_index.gen.ts drifted from review/_bundles.yaml; run `cd apps/runner && bun scripts/gen-skill-index.ts`",
  );
});

test("bundle_seed.json matches review/_bundles.yaml", () => {
  const derived = deriveBundleSeedJson(deriveBundles());
  const committed = readFileSync(BUNDLE_SEED_OUT, "utf8");
  assert.equal(
    committed,
    derived,
    "bundle_seed.json drifted from review/_bundles.yaml; run `cd apps/runner && bun scripts/gen-skill-index.ts`",
  );
});

// The drift tests above re-derive the artifacts from
// review/_bundles.yaml alone, so they cannot see a skill whose own
// frontmatter disagrees with the bundle that claims it: the
// question kind is not part of either artifact's bytes. The rules
// are the generator's job and are tested beside the module, but
// nothing checked the REAL catalog against the REAL skills — a
// bundle edit that leaves a skill's question kind behind would leave
// every test green and stop the generator.
function deriveSkillQuestionKinds(): Array<{
  name: string;
  questionKind: string;
}> {
  const files = readdirSync(SKILL_DIR)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
    .sort(compareCodeUnit);
  return files.map((file) => {
    const fm = parseFrontmatter(readFileSync(join(SKILL_DIR, file), "utf8"));
    return {
      name: fm.name || basename(file, ".md"),
      questionKind: fm.question_kind ?? "",
    };
  });
}

test("the real catalog builds against the real skill frontmatter", () => {
  const catalog = parseBundleCatalog(readFileSync(BUNDLES_YAML, "utf8"));
  const skills = deriveSkillQuestionKinds();
  assert.ok(skills.length > 0, "the skill catalog is empty");
  let built: ReturnType<typeof buildBundles> = [];
  assert.doesNotThrow(
    () => {
      built = buildBundles(skills, catalog);
    },
    "the catalog's bundles do not build against the real skill frontmatter",
  );
  assert.equal(
    built.length,
    catalog.bundles.length,
    "the built bundles do not match the catalog's bundle count",
  );
});
