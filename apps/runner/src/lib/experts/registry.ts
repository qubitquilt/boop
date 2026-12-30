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
// dispatcher takes the top entries the ceiling allows.
// MAX_DISPATCH_SKILLS is that ceiling for a runner with no
// tenant quota bound. Effort is metadata for the menu and the
// per-skill brief emphasis — it does not gate selection.
//
// Concern bundles (BOOP-1369) group the catalog's skills by the
// question kind they answer, so a concern is a property of the
// catalog rather than of a ranking: the bundles below come from
// the generated bundle index, and an always-on bundle is
// mandatory for every contract of the kinds it applies to.
//
// BOOP-1378 narrows that catalog per run: the receiver resolves the
// concern bundles the tenant's tier may dispatch and the Job carries
// them, and the registry binds them as the run's bundle menu. The
// menu filters the bundle readers below; the skill menu (the tenant's
// resolved skill set) is a different menu with a different owner.

import {
  SKILL_INDEX,
  type SkillIndexEntry,
} from "./skill_index.gen.ts";
import {
  BUNDLE_INDEX,
  type BundleIndexEntry,
} from "./bundle_index.gen.ts";
import { compareCodeUnit } from "../strings.ts";

// The panel ceiling for a runner with no tenant quota bound
// (the local-review path, tests, pre-292 receivers). A
// receiver-resolved tier quota always wins over this value;
// the complexity decision's ceiling sits between them.
export const MAX_DISPATCH_SKILLS = 10;

// --- BOOP-49 D5: the resolved skill set ---------------------
//
// When the receiver resolved the dispatch set (BOOP_SKILLS_JSON:
// {plan, quota, skills:[{name,...}]}) the menu the classifier
// ranks and the ceiling selectSkills applies are DB-driven:
// tier-filtered, allow-listed, and capped by tier_skill_quotas.
// The static catalog + MAX_DISPATCH_SKILLS remain the fallback
// shape for a runner without the env (local reviews, tests,
// pre-292 receivers).

let resolvedCeiling: number | null = null;
let resolvedNames: Set<string> | null = null;
// BOOP-343: the resolved skill names in the order the receiver sent
// them (name ASC), kept so the fallback can rank the menu
// deterministically. Null when no BOOP_SKILLS_JSON is bound.
let resolvedNamesInOrder: string[] | null = null;
// BOOP-94: the complexity decision's ceiling. Only consulted when
// no tenant quota is bound.
let complexityCeiling: number | null = null;

export type ResolvedSkillsDoc = {
  plan?: string;
  quota?: number;
  skills?: Array<{ name?: unknown }>;
};

// normalizeQuota coerces a quota value — a JSON number or the
// BOOP_SKILL_QUOTA string — to an integer >= 1, or null when it is
// absent or invalid.
function normalizeQuota(v: unknown): number | null {
  const n = typeof v === "string" ? Number.parseInt(v, 10) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 1
    ? Math.floor(n)
    : null;
}

// --- BOOP-1378: the resolved packet set ---------------------
//
// When the receiver resolved the packet set (BOOP_PACKET_SET_JSON:
// {tenant_id, plan, quota, bundles:[{name, eligible_skills,...}]})
// the BUNDLE menu is DB-driven: the concern bundles the tenant's tier
// may dispatch. The static catalog remains the fallback shape for a
// runner without the env (local reviews, tests, pre-292 receivers).
//
// Two menus, two owners. The bundle menu is the one the plan assigns
// from and the one a packet dispatches under. The SKILL menu is the
// tenant's resolved skill set (BOOP_SKILLS_JSON), and it is the one
// the fallback's skill dispatch ranks. `configureResolvedSkills` owns
// it; this module's packet-set binding must not touch it — the
// packet set's skills are the bundle set's skills, not the tenant's
// skill set, and binding them over the resolved skill set would
// silently replace the tenant's menu with a subset of it.
//
// The document's per-bundle skill list is the receiver's record of
// what the tenant may run inside that bundle: the receiver trims each
// bundle to the skills the tenant's allow-list, the tier and the
// enabled rows leave. The runner binds that list, so a packet
// dispatches the bundle's runnable skills and not the catalog's whole
// list. The list is a tenant boundary, so it narrows: a bundle the
// document names without a skill list dispatches nothing.
//
// The always-on answer needs no field either. The receiver folds the
// always-on bundles into the set it sends — a bundle whose skills are
// all unrunnable is not in the set at all — and the runner reads the
// catalog's own always-on flag against the bound menu, which is the
// same answer.
//
// The ceiling is the per-review packet budget, not a cap on the set:
// the plan picks the packets out of the set and stops at the ceiling.
// The ceiling the plan applies is the Job's own BOOP_SKILL_QUOTA (the
// tier's packet ceiling since #1370) — one number, read once, in
// `range_partition.ts`'s `resolveCeiling`. The document's copy is
// reported, never applied: a second source for the same number is
// how a ceiling and its copy drift apart.
//
// Only `bundles` is required: the binder reads the names and the
// per-bundle skill lists, and treats every other field as the report
// it is — the tenant, the tier, and the ceiling the plan does not
// apply.

export type ResolvedPacketSetDoc = {
  tenant_id?: string;
  plan?: string;
  quota?: number;
  bundles?: Array<{
    name?: string;
    eligible_skills?: Array<string>;
  }>;
};

// The bound bundle menu: the concern bundles the tenant's tier may
// dispatch, each with the skills the tenant may run inside it. Null
// when no packet set is bound — the static catalog is the menu then.
let boundBundleMenu: Map<string, readonly string[]> | null = null;

/**
 * configureResolvedBundles binds BOOP_PACKET_SET_JSON into the
 * registry as the run's bundle menu.
 *
 * The menu is the concern bundles the tenant's tier may dispatch. A
 * bundle the set does not name cannot be assigned to a contract and
 * cannot be dispatched; a bundle the runner's catalog does not have
 * never reaches a packet.
 *
 * The menu also carries each bundle's runnable skills: the skills the
 * receiver left in the bundle after the tenant's allow-list, the tier
 * and the enabled rows were applied. A packet dispatches those, not
 * the catalog's whole list, so the tenant's allow-list binds the plan
 * path the way it binds the skill dispatch path.
 *
 * It binds ONE menu. The skill menu — the tenant's resolved skill
 * set, which the fallback's dispatch reads — belongs to
 * `configureResolvedSkills` and is left alone here.
 *
 * Returns {documentCeiling, namedBundles, plan} on success, null when
 * raw is absent (the fallback stays armed). A corrupt document is
 * logged by the caller and ignored — the run continues on the static
 * catalog rather than failing.
 */
export function configureResolvedBundles(
  raw: string | null | undefined,
): { documentCeiling: number; namedBundles: number; plan: string } | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    // Unbinding (null/absent) restores the static catalog —
    // the local-review path and tests rely on the reset.
    boundBundleMenu = null;
    return null;
  }
  let doc: ResolvedPacketSetDoc;
  try {
    doc = JSON.parse(raw) as ResolvedPacketSetDoc;
  } catch {
    // A document the runner cannot read leaves the static catalog,
    // which is what the caller's log line says.
    boundBundleMenu = null;
    return null;
  }
  // The menu is the bundle names, each with the skills the tenant may
  // run inside it. The skill menu is the tenant's resolved skill set,
  // read elsewhere.
  const bundles = Array.isArray(doc?.bundles) ? doc.bundles : null;
  if (!bundles) {
    // A document without a bundle list is not a packet set. The
    // caller logs it and the run continues on the static catalog.
    boundBundleMenu = null;
    return null;
  }
  const menu = new Map<string, readonly string[]>();
  for (const bundle of bundles) {
    const name = typeof bundle?.name === "string" ? bundle.name.trim() : "";
    if (name === "") continue;
    // A bundle the document names without a skill list dispatches
    // nothing: the list is a tenant boundary, so a missing one is not
    // read as "the whole catalog".
    const listed = Array.isArray(bundle?.eligible_skills) ? bundle.eligible_skills : [];
    const runnable: string[] = [];
    for (const skill of listed) {
      if (typeof skill !== "string") continue;
      const trimmed = skill.trim();
      if (trimmed === "" || runnable.includes(trimmed)) continue;
      runnable.push(trimmed);
    }
    menu.set(name, runnable);
  }
  boundBundleMenu = menu;
  // The document's copy of the packet ceiling, for the boot log. The
  // plan's ceiling is the Job's BOOP_SKILL_QUOTA.
  const documentCeiling = normalizeQuota(doc?.quota) ?? 0;
  const plan = typeof doc?.plan === "string" ? doc.plan.trim() : "";
  return { documentCeiling, namedBundles: menu.size, plan };
}

/**
 * resolvedBundleMenu is the bound bundle menu: the concern bundles
 * the tenant's tier may dispatch, sorted by name. Null when no packet
 * set is bound — the static catalog is the menu then.
 *
 * The boot log line and the run's status read it, so the run says
 * which concerns it could choose from.
 */
export function resolvedBundleMenu(): readonly string[] | null {
  if (boundBundleMenu === null) return null;
  return [...boundBundleMenu.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * eligibleBundleCount is how many bundles the runner can actually
 * dispatch for the kinds this run's contracts carry.
 *
 * A bundle counts when three things hold: the menu names it, the
 * runner's catalog has it, and it applies to a kind the run's
 * contracts actually carry. The kind is the reading that matters: a
 * menu holding only the documentation bundle cannot serve an api
 * contract, so a tenant whose menu cannot serve any of the change's
 * contracts takes the fallback rather than running a plan whose
 * packets have no assignable bundle.
 *
 * A bundle with no runnable skill does not count either — there is
 * nothing to dispatch under it.
 *
 * Zero means a tenant whose tier buys no concern bundle this change
 * can use. There is nothing to assign, so the review takes the
 * fallback path rather than dispatching packets with no concern.
 */
export function eligibleBundleCount(kinds: readonly string[]): number {
  const menu = boundBundleMenu;
  const names = menu === null ? BUNDLE_NAMES : [...menu.keys()];
  let count = 0;
  for (const name of names) {
    const bundle = BUNDLES[name];
    if (!bundle) continue;
    const applies = kinds.some((kind) => bundle.contractKinds.includes(kind));
    if (!applies) continue;
    if (bundleSkills(name).length === 0) continue;
    count += 1;
  }
  return count;
}

/**
 * inBundleMenu answers whether a bundle is in the bound menu.
 *
 * An unbound menu (no BOOP_PACKET_SET_JSON) admits every catalog
 * bundle: the static catalog is the menu then.
 */
function inBundleMenu(name: string): boolean {
  return boundBundleMenu === null || boundBundleMenu.has(name);
}

// configureResolvedSkills binds BOOP_SKILLS_JSON into the
// registry. Returns {ceiling, count} on success, null when
// raw is absent (the fallback stays armed). A corrupt
// document is logged by the caller and ignored — the run
// continues on the static catalog rather than failing.
//
// BOOP-343 follow-up: `fallbackQuota` is the receiver's separate
// BOOP_SKILL_QUOTA env. It is consulted only when the JSON
// document carries no usable quota — a cross-check so a malformed
// quota in one env cannot silently flatten the tier ceiling to 3.
export function configureResolvedSkills(
  raw: string | null | undefined,
  fallbackQuota?: string | number | null,
): { ceiling: number; count: number } | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    // Unbinding (null/absent) restores the static catalog —
    // the local-review path and tests rely on the reset.
    resolvedNames = null;
    resolvedNamesInOrder = null;
    resolvedCeiling = null;
    return null;
  }
  let doc: ResolvedSkillsDoc;
  try {
    doc = JSON.parse(raw) as ResolvedSkillsDoc;
  } catch {
    return null;
  }
  const skills = Array.isArray(doc?.skills) ? doc.skills : [];
  const names = new Set<string>();
  const namesInOrder: string[] = [];
  for (const s of skills) {
    if (s && typeof s.name === "string" && s.name.trim() !== "") {
      const n = s.name.trim();
      if (!names.has(n)) {
        names.add(n);
        namesInOrder.push(n);
      }
    }
  }
  const quota = normalizeQuota(doc?.quota) ?? normalizeQuota(fallbackQuota) ?? MAX_DISPATCH_SKILLS;
  resolvedNames = names;
  resolvedNamesInOrder = namesInOrder;
  resolvedCeiling = quota;
  return { ceiling: quota, count: names.size };
}

// dispatchCeiling: the ceiling selectSkills applies — the
// tier quota when the receiver resolved one, else the
// complexity decision's ceiling, else the static 10.
export function dispatchCeiling(): number {
  // A tenant quota always wins. Only when none is bound does the
  // BOOP-94 complexity score get a say — that ordering is the
  // contract the ticket promises.
  return resolvedCeiling ?? complexityCeiling ?? MAX_DISPATCH_SKILLS;
}

/**
 * configureDispatchCeiling overrides the dispatch ceiling for one
 * run without touching the tenant-resolved quota. BOOP-94's
 * complexity decision uses it to widen or narrow the panel on the
 * static catalog; a null argument restores the static default.
 */
export function configureDispatchCeiling(ceiling: number | null): void {
  complexityCeiling =
    typeof ceiling === "number" && Number.isFinite(ceiling) && ceiling >= 1
      ? Math.floor(ceiling)
      : null;
}

// isDispatchable: name → is the skill in the resolved menu?
// Always true when no BOOP_SKILLS_JSON is bound (the static
// catalog applies).
export function isDispatchable(name: string): boolean {
  return resolvedNames === null || resolvedNames.has(name);
}

// resolvedMenu is the ordered dispatchable menu (BOOP-343): the
// receiver-resolved names in the order BOOP_SKILLS_JSON carried
// them (name ASC), or the full static catalog when no resolved
// set is bound. Both the classifier's skill question and the
// empty-ranking fallback rank this menu, so the classifier only
// ever ranks what can actually run and the fallback always has a
// non-empty panel when the tenant has any eligible skill.
export function resolvedMenu(): string[] {
  // Filter to names the runner's catalog actually has: a stale
  // receiver row (a skill renamed on disk but still seeded) would
  // otherwise reach the panel and make defaultExpert throw, or
  // show the classifier a bare-name criterion (review follow-up).
  if (!resolvedNamesInOrder) return [...SKILL_NAMES];
  return resolvedNamesInOrder.filter((n) => Boolean(SKILLS[n]));
}

export type SkillInfo = {
  description: string;
  effort: number;
  bucket: "correctness" | "pattern";
  riskTags: readonly string[];
  file: string;
};

// SKILLS: name → metadata. Built from the generated index at
// import time. Null-prototype so a lens named "__proto__" or
// "constructor" never resolves an inherited Object.prototype member.
// Readonly so consumers treat the catalog as data. It has no prototype
// methods: use Object.prototype.hasOwnProperty.call(SKILLS, name).
export const SKILLS: Readonly<Record<string, SkillInfo>> = Object.assign(
  Object.create(null) as Record<string, SkillInfo>,
  Object.fromEntries(
    SKILL_INDEX.map((s: SkillIndexEntry) => [
      s.name,
      {
        description: s.description,
        effort: s.effort,
        bucket: s.bucket,
        riskTags: s.riskTags,
        file: s.file,
      } satisfies SkillInfo,
    ]),
  ),
);

// SKILL_NAMES: the closed vocabulary the classifier may rank.
export const SKILL_NAMES: readonly string[] = SKILL_INDEX.map((s) => s.name);

/**
 * isSecurityLens reports whether a catalog skill declares the `security`
 * risk tag. BOOP-1671's mechanical-gate exception uses this declared
 * capability rather than guessing from a skill's name or prose, so a
 * shipped lens actually reaches the narrowed panel.
 */
export function isSecurityLens(name: string): boolean {
  return Boolean(SKILLS[name]?.riskTags.includes("security"));
}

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
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// --- BOOP-1369: the concern bundles ----------------------
//
// A concern bundle is a named group of skills that answer the same
// question kind. The catalog declares the bundles beside the skill
// bodies (`review/_bundles.yaml`); the generated index carries them
// here. The plan (a later ticket) picks a bundle per contract, and
// an always-on bundle is mandatory for every contract of the kinds
// it applies to — the coverage a bundle carries is a property of
// the catalog, not of a ranking.

export type BundleInfo = {
  questionKind: string;
  description: string;
  contractKinds: readonly string[];
  alwaysOn: boolean;
  skills: readonly string[];
};

// BUNDLES: name → metadata. Built from the generated index at
// import time. Null-prototype, like SKILLS, so a bundle named
// "__proto__" never resolves an inherited member.
export const BUNDLES: Readonly<Record<string, BundleInfo>> = Object.assign(
  Object.create(null) as Record<string, BundleInfo>,
  Object.fromEntries(
    BUNDLE_INDEX.map((b: BundleIndexEntry) => [
      b.name,
      {
        questionKind: b.questionKind,
        description: b.description,
        contractKinds: b.contractKinds,
        alwaysOn: b.alwaysOn,
        skills: b.skills,
      } satisfies BundleInfo,
    ]),
  ),
);

// BUNDLE_NAMES: every bundle the catalog defines, sorted.
export const BUNDLE_NAMES: readonly string[] = BUNDLE_INDEX.map((b) => b.name).sort(
  compareCodeUnit,
);

// bundlesForContractKind: the bundles that apply to one contract
// kind, sorted by name. An unknown kind yields an empty list — the
// plan has no bundle to assign.
//
// A bound menu narrows the list to the bundles the tenant's tier may
// dispatch (BOOP-1378): a bundle the resolved set does not include
// cannot be assigned to a contract.
export function bundlesForContractKind(kind: string): string[] {
  return BUNDLE_INDEX.filter(
    (b) => appliesToContractKind(b, kind) && inBundleMenu(b.name),
  )
    .map((b) => b.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// alwaysOnBundlesForContractKind: the always-on subset of the
// bundles that apply to one contract kind. These are mandatory:
// the plan cannot drop them, so the concern they carry cannot go
// unrun the way a category lost a ranking used to.
//
// The bound menu applies here too (BOOP-1378): an always-on bundle
// the tenant's tier excludes is not a bundle this run may dispatch.
export function alwaysOnBundlesForContractKind(kind: string): string[] {
  return BUNDLE_INDEX.filter(
    (b) =>
      b.alwaysOn && appliesToContractKind(b, kind) && inBundleMenu(b.name),
  )
    .map((b) => b.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// appliesToContractKind answers whether a bundle applies to a kind.
//
// The kind is a plain string here, not the catalog's `ContractKind`:
// the registry answers for whatever kind it is asked about, and a
// kind outside the vocabulary has no bundle — an empty list, which is
// the answer the plan's fallback needs. The bundle's own kinds are
// the catalog's closed vocabulary, and the widening assignment below
// is what lets a string be compared against them.
function appliesToContractKind(bundle: BundleIndexEntry, kind: string): boolean {
  const kinds: readonly string[] = bundle.contractKinds;
  return kinds.includes(kind);
}

// bundleSkills: the skill names a bundle dispatches, sorted. An
// unknown bundle yields an empty list.
//
// A bundle outside the bound menu yields an empty list too
// (BOOP-1378): a bundle the runner's catalog does not have cannot be
// dispatched, and a bundle the tenant's tier excludes cannot be
// dispatched either.
//
// Inside the bound menu the list is the receiver's own: the skills
// the tenant may run in that bundle, not the catalog's whole list.
// The skill menu narrows it further — the tenant's resolved skill set
// is the other half of the same boundary, and a skill outside it is
// not dispatchable however the bundle names it. The skill menu is
// read here and never written: it belongs to
// `configureResolvedSkills`.
export function bundleSkills(name: string): string[] {
  const bundle = BUNDLES[name];
  if (!bundle) return [];
  const menu = boundBundleMenu;
  const named = menu === null ? bundle.skills : (menu.get(name) ?? []);
  return [...named]
    .filter((s) => Boolean(SKILLS[s]) && isDispatchable(s))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * DEFAULT_BUNDLE_QUESTION is the question a packet with no concern
 * bundle answers.
 *
 * The runner does not invent a concern: a packet with no bundle asks
 * the generic review question. The packet's prompt and the
 * orchestrator's judgment both read it, so the two cannot drift on
 * what an unnamed bundle is asking.
 */
export const DEFAULT_BUNDLE_QUESTION =
  "Review the contracts and the changed ranges for defects.";

/**
 * bundleQuestion is the question a concern bundle answers.
 *
 * The catalog's `questionKind` names the kind of question; the
 * description says it in words. Both travel together: a packet asks
 * the question, and the orchestrator (#1375) judges a finding against
 * it. One spelling, so the packet's prompt and the orchestrator's
 * decision state cannot disagree about what was asked.
 *
 * Null when the catalog has no such bundle: the caller decides what to
 * ask then, and the runner never guesses a concern.
 */
export function bundleQuestion(name: string): string | null {
  const bundle = BUNDLES[name];
  if (!bundle) return null;
  return [
    bundle.description,
    "",
    `The concern bundle \`${name}\` answers this question (question kind: \`${bundle.questionKind}\`).`,
  ].join("\n");
}

/**
 * bundleQuestionOrDefault is the question a bundle answers, with the
 * generic review question standing in for a bundle the catalog does
 * not have.
 *
 * Every surface that asks a packet's question reads it here: the
 * packet's prompt, the orchestrator's judgment, the finding's
 * assignment (#1376), and the completeness score. One spelling of the
 * fallback, so no two of them can drift on what an unnamed bundle is
 * asking.
 */
export function bundleQuestionOrDefault(name: string): string {
  return bundleQuestion(name) ?? DEFAULT_BUNDLE_QUESTION;
}

/**
 * normalizePacketBundles returns the non-empty, unique concern bundle
 * names in order (BOOP-1394). Every packet consumer reads bundle lists
 * through this one helper so trimming and de-duplication cannot drift.
 */
export function normalizePacketBundles(
  bundles: readonly string[] | undefined,
): string[] {
  const unique: string[] = [];
  for (const raw of bundles ?? []) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed !== "" && !unique.includes(trimmed)) unique.push(trimmed);
  }
  return unique;
}

/**
 * packetQuestions is the question text a packet answers across all
 * concern bundles it carries (BOOP-1394).
 *
 * A single-bundle packet keeps the exact `bundleQuestionOrDefault`
 * shape. A multi-bundle packet asks every bundle's question in
 * bundle order (selected first, always-on after) so the model's
 * chosen concern and the mandatory concern both reach the prompt,
 * the orchestrator, and the completeness score from one owner.
 */
export function packetQuestions(bundles: readonly string[]): string {
  const unique = normalizePacketBundles(bundles);
  if (unique.length === 0) return DEFAULT_BUNDLE_QUESTION;
  if (unique.length === 1) return bundleQuestionOrDefault(unique[0]!);
  return unique
    .map((name, index) => `${index + 1}. \`${name}\`: ${bundleQuestionOrDefault(name)}`)
    .join("\n\n");
}
