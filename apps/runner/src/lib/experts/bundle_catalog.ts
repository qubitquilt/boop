// The concern-bundle catalog (BOOP-1369).
//
// A concern bundle is a named group of review skills that answer
// the SAME question kind. The catalog's bundle definitions live in
// `apps/k8s/base/runner-config/skills/boop/review/_bundles.yaml`,
// beside the skill bodies they group. This module owns the model,
// the checks, and the two renderings the generator writes:
//
//   - the runner's bundle index (`bundle_index.gen.ts`), which the
//     runtime reads at import time;
//   - the receiver's bundle seed (`bundle_seed.json`), which the
//     receiver seeds its bundle tables from.
//
// The checks are hard errors, not warnings:
//
//   - a bundle that mixes question kinds is rejected — every skill
//     in a bundle answers the bundle's one question kind, and the
//     skill's own frontmatter carries the kind it answers;
//   - a skill that belongs to no bundle is rejected;
//   - a skill that belongs to two bundles is rejected;
//   - a bundle that names a skill the catalog does not have is
//     rejected;
//   - a bundle that names a contract kind outside the catalog's
//     vocabulary is rejected;
//   - a bundle that takes the not-applicable option's name is
//     rejected.
//
// The module is pure: it reads nothing and writes nothing. The
// generator calls it, and the tests call it.

import { parse as parseYaml } from "yaml";

import { compareCodeUnit } from "../strings.ts";

// NOT_APPLICABLE_BUNDLE is the choice key the assignment's questions
// use for "the contract carries no concern of its own". It travels in
// the same criteria map as the bundle names, so a bundle that took it
// would shadow the option and a model that picked it would read as the
// not-applicable outcome. The parser refuses the name where the bundle
// is defined, not where the assignment reads the answer.
export const NOT_APPLICABLE_BUNDLE = "not_applicable";

// BundleDefinition is one concern bundle as the catalog declares
// it. `contractKinds` are the kinds of contract the bundle applies
// to; `alwaysOn` marks the bundle mandatory for every contract of
// those kinds.
export type BundleDefinition = {
  name: string;
  questionKind: string;
  description: string;
  contractKinds: string[];
  alwaysOn: boolean;
  skills: string[];
};

// BundleCatalog is the parsed bundle file: the closed
// contract-kind vocabulary plus the bundle definitions.
export type BundleCatalog = {
  contractKinds: string[];
  bundles: BundleDefinition[];
};

// SkillQuestionKind is the one fact the bundle checks need from a
// skill: the question kind the skill answers.
export type SkillQuestionKind = {
  name: string;
  questionKind: string;
};

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`bundle catalog: ${what} must be a mapping`);
  }
  return value as Record<string, unknown>;
}

function asText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`bundle catalog: ${what} must be a non-empty string`);
  }
  return value.trim();
}

function asTextList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`bundle catalog: ${what} must be a non-empty list`);
  }
  return value.map((entry, i) => asText(entry, `${what}[${i}]`));
}

// parseBundleCatalog reads the catalog's bundle file. It rejects a
// file whose shape is wrong: a missing vocabulary, a missing field,
// a duplicate bundle name, or a contract kind outside the
// vocabulary.
export function parseBundleCatalog(text: string): BundleCatalog {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`bundle catalog: not valid YAML: ${reason}`);
  }
  const root = asRecord(doc, "the bundle catalog");
  const contractKinds = asTextList(root["contract_kinds"], "contract_kinds");
  const vocabulary = new Set(contractKinds);

  const rawBundles = root["bundles"];
  if (!Array.isArray(rawBundles) || rawBundles.length === 0) {
    throw new Error("bundle catalog: bundles must be a non-empty list");
  }

  const bundles: BundleDefinition[] = [];
  const seen = new Set<string>();
  rawBundles.forEach((raw, i) => {
    const entry = asRecord(raw, `bundles[${i}]`);
    const name = asText(entry["name"], `bundles[${i}].name`);
    if (name === NOT_APPLICABLE_BUNDLE) {
      throw new Error(
        `bundle catalog: the bundle name ${name} is reserved for the assignment's not-applicable option`,
      );
    }
    if (seen.has(name)) {
      throw new Error(`bundle catalog: duplicate bundle ${name}`);
    }
    seen.add(name);
    const kinds = asTextList(
      entry["contract_kinds"],
      `bundle ${name}: contract_kinds`,
    );
    for (const kind of kinds) {
      if (!vocabulary.has(kind)) {
        throw new Error(
          `bundle catalog: bundle ${name} names the contract kind ${kind}, which is outside the vocabulary (${contractKinds.join(", ")})`,
        );
      }
    }
    const alwaysOn = entry["always_on"];
    if (alwaysOn !== undefined && typeof alwaysOn !== "boolean") {
      throw new Error(
        `bundle catalog: bundle ${name}: always_on must be a boolean`,
      );
    }
    bundles.push({
      name,
      questionKind: asText(
        entry["question_kind"],
        `bundle ${name}: question_kind`,
      ),
      description: asText(
        entry["description"],
        `bundle ${name}: description`,
      ),
      contractKinds: kinds,
      alwaysOn: alwaysOn === true,
      skills: asTextList(entry["skills"], `bundle ${name}: skills`),
    });
  });

  return { contractKinds, bundles };
}

// buildBundles checks the catalog's bundles against the skill
// catalog and returns them in a stable order (by bundle name, with
// each bundle's skills sorted).
//
// The rules it enforces are the ones the catalog cannot violate by
// accident: a bundle holds skills of one question kind only, every
// skill belongs to exactly one bundle, and every skill a bundle
// names exists in the catalog.
export function buildBundles(
  skills: readonly SkillQuestionKind[],
  catalog: BundleCatalog,
): BundleDefinition[] {
  const kindByName = new Map<string, string>();
  for (const skill of skills) {
    if (kindByName.has(skill.name)) {
      throw new Error(`bundle catalog: duplicate skill ${skill.name}`);
    }
    if (skill.questionKind.trim() === "") {
      throw new Error(
        `bundle catalog: the skill ${skill.name} has no question kind`,
      );
    }
    kindByName.set(skill.name, skill.questionKind);
  }

  const owner = new Map<string, string>();
  const bundles: BundleDefinition[] = [];
  for (const bundle of catalog.bundles) {
    for (const skill of bundle.skills) {
      const kind = kindByName.get(skill);
      if (kind === undefined) {
        throw new Error(
          `bundle ${bundle.name}: the skill ${skill} is not in the catalog`,
        );
      }
      if (kind !== bundle.questionKind) {
        throw new Error(
          `bundle ${bundle.name} mixes question kinds: the skill ${skill} answers ${kind}, the bundle answers ${bundle.questionKind}`,
        );
      }
      const previous = owner.get(skill);
      if (previous !== undefined) {
        throw new Error(
          `the skill ${skill} belongs to two bundles (${previous} and ${bundle.name}); every skill belongs to exactly one bundle`,
        );
      }
      owner.set(skill, bundle.name);
    }
    bundles.push({
      ...bundle,
      contractKinds: [...bundle.contractKinds],
      skills: [...bundle.skills].sort(compareCodeUnit),
    });
  }

  for (const skill of skills) {
    if (!owner.has(skill.name)) {
      throw new Error(
        `the skill ${skill.name} belongs to no bundle; every skill belongs to exactly one bundle`,
      );
    }
  }

  return bundles.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// renderBundleIndex renders the runner's bundle index: the
// import-time catalog the runner reads, beside the skill index.
//
// The runner's catalog is TypeScript, so its fields are camelCase;
// the receiver's seed (renderBundleSeed) keeps the snake_case the
// Go structs read.
//
// The contract-kind vocabulary travels with the index. The YAML is
// the source of truth for the closed set of contract kinds, and the
// runner's code needs that set as a TYPE: a contract card names one
// kind, and the assignment (a later ticket) matches a card against
// the bundles that apply to that kind. A hand-written union beside
// the catalog would be a second copy of a closed vocabulary, so the
// index carries the list as a const tuple and derives the union from
// it — one source of truth, and the type follows it.
export function renderBundleIndex(
  vocabulary: readonly string[],
  bundles: readonly BundleDefinition[],
): string {
  const kinds = vocabulary.map((kind) => JSON.stringify(kind)).join(", ");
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

// renderBundleSeed renders the receiver's bundle seed: one row per
// bundle, seeded into the receiver's bundle tables at boot.
export function renderBundleSeed(bundles: readonly BundleDefinition[]): string {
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
