// PR classifier.
//
// QUB-94: identify the PR type so the dispatch sub-stage
// (QUB-95) can pick the right experts. The classifier is
// the first sub-stage inside the `sniff` macro-stage's
// sub-workflow. It runs before the LLM-powered dispatch /
// gather / narrate pipeline.
//
// BOOP-91: the classifier asks the Decisions API (Jev) two
// typed questions in one request — `pr_type` over the seven
// PR_TYPES, and `skills` over the 28 registry names — and takes
// the top three by the returned probabilities.
//
// What that replaced: a chat completion asking for "ONE LINE OF
// JSON with two keys", whose reply went through four fuzzy
// layers (`parseClassifyReply` → `normalizeClassification` →
// `normalizeRanked` → `snapExpertName`). Each of those was a
// silent-routing-failure surface: a skill name that snapped to
// the wrong entry dispatched the wrong expert and posted a
// review that never looked at the right lens. Confidence was a
// guess about how literally the model had matched the prompt
// (`verbatim ? "high" : "medium"`).
//
// A choice answer is a key we defined, so `snapExpertName` is
// unnecessary by construction — an unrecognised answer cannot
// reach `pickExperts`.
//
// The downstream contract is unchanged: `{ type, confidence,
// ranked, degraded }`, and any failure still yields
// `{ type: "unknown", confidence: "low", degraded: true }` so
// the dispatcher picks the default pool. Classification is a
// routing decision, not a correctness gate; the fallback must
// not block the run.
//
// Pre-2026-08-28 the classifier was a stub that returned
// `{ type: "unknown", confidence: "low" }` for every PR.
// That collapsed the lens pool to two experts (design-pattern
// + readability) on every PR regardless of type. PR #214
// (`fix(runner): write credential helper store file in
// git-credential URL format`) is a bug-fix that wants
// regression-hunter + test-quality, not design-pattern +
// readability — the stub routing missed the bug's actual
// concerns. The real classifier is the fix.

import type { Ctx, Deps, Classification } from "../types.ts";
import { scopeForRun, scopeDepsFrom, type DiffScope } from "./diff_scope.ts";
import {
  SKILLS,
  SKILL_NAMES,
  dispatchCeiling,
  resolvedMenu,
} from "./experts/registry.ts";
import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  clearsThreshold,
  answerProbability,
  isDecisionEnabled,
  type DecisionName,
} from "./decisions/policy.ts";
import type {
  ChoiceAnswer,
  DecisionQuestion,
  DecisionsResponse,
} from "./decisions/types.ts";

// The PR type vocabulary. The dispatch sub-stage (QUB-95)
// maps a type to a set of experts. Adding a new type means
// updating both this list and the dispatcher's mapping.
export const PR_TYPES = [
  "feature",
  "bug-fix",
  "refactor",
  "docs",
  "test-only",
  "infra",
  "unknown",
] as const;

export type PrType = (typeof PR_TYPES)[number];

// The single unknown fallback every failure path shares. Kept as
// one value so "what happens when classify cannot answer" has one
// answer, not five slightly different ones.
function unknownClassification(): Classification {
  return { type: "unknown", confidence: "low", degraded: true };
}

// BOOP-49: the PR-type → default skill pools moved to a
// standalone module (experts/pr_type_pools.ts) so the receiver's
// seed generator can import them without pulling in the
// classifier's runtime dependencies. Re-exported here for the
// existing callers (pickExperts, classify.test.ts). The runtime
// source of truth is now the receiver's `pr_type_experts` table,
// bound via BOOP_PR_TYPE_EXPERTS_JSON; the static map is the
// fallback for a runner without the env.
import { defaultRankedForType } from "./experts/pr_type_pools.ts";
export { defaultRankedForType };
export {
  PR_TYPE_DEFAULT_POOLS,
  configurePRTypeExperts,
} from "./experts/pr_type_pools.ts";


// PR_TYPE_CRITERIA: the seven buckets described in the prose the
// classifier prompt used to carry, lifted verbatim. The vocabulary
// now lives here rather than in a prompt string, so it cannot drift
// out of sync with PR_TYPES — the keys ARE the types.
const PR_TYPE_CRITERIA: Record<PrType, string> = {
  feature: "a new capability (new endpoint, new env var, new export, new UI surface)",
  "bug-fix": "a fix to broken or unsafe existing behaviour",
  refactor: "a non-functional restructuring of existing code",
  docs: "documentation or comment-only changes",
  "test-only": "adds or changes tests only; no production code",
  infra: "build / CI / deploy / dependency changes",
  unknown: "none of the above; you are not confident",
};

// SKILL_CRITERIA: name → description, straight from the registry.
// BOOP-343: the menu is the resolved (tier-eligible) set, so the
// classifier only ranks skills that can actually run — a pick
// outside the tier set is no longer silently dropped by the
// dispatch filter. The full catalog applies when no resolved set
// is bound (local reviews, tests).
function skillCriteria(): Record<string, string> {
  return Object.fromEntries(
    resolvedMenu().map((name) => [name, SKILLS[name]?.description ?? name]),
  );
}

// The two questions, in one request. Question ids are ours; the
// model never sees them, so each `instructions` is self-contained
// and addresses the state by its field name.
function buildClassifyQuestions(): Record<string, DecisionQuestion> {
  return {
    pr_type: {
      type: "choice",
      instructions: `Classify this pull request into exactly one category, using \`title\`, \`files\` and \`shortstat\`.`,
      criteria: PR_TYPE_CRITERIA,
    },
    skills: {
      type: "choice",
      instructions: `Which review skills should run on this pull request? Pick the single most important one. The dispatcher picks up to ${dispatchCeiling()} of the most important skills, so prefer the checklist this PR cannot be reviewed without over a broader or safer-sounding one.`,
      criteria: skillCriteria(),
    },
  };
}

/**
 * Read a `pr_type` answer back into a PrType.
 *
 * The criteria keys are PR_TYPES, so a `choice` is one by
 * construction. The set membership check is defence in depth
 * against a provider that echoes a key we did not send — it
 * yields the unknown fallback rather than a type the dispatcher's
 * mapping has no pool for.
 */
export function readPrType(answer: ChoiceAnswer | undefined): PrType | null {
  const choice = answer?.choice;
  if (!choice) return null;
  return (PR_TYPES as readonly string[]).includes(choice)
    ? (choice as PrType)
    : null;
}

/**
 * Top-N skills by the probability the answer returned.
 *
 * Returns null when no distribution came back — the caller then
 * falls back to `defaultRankedForType` rather than guessing an
 * order. Only keys we offered are considered, so a probability
 * the provider invented cannot enter the dispatch list.
 */
export function rankSkillsByProbability(
  probabilities: Record<string, number> | undefined,
  limit: number,
): string[] | null {
  if (!probabilities) return null;
  const ranked = Object.entries(probabilities)
    .filter(([name, p]) => SKILL_NAMES.includes(name) && typeof p === "number")
    .sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return null;
  return ranked.slice(0, limit).map(([name]) => name);
}

/**
 * Map a decision's confidence onto the existing high|medium|low
 * field. Thresholds live in policy.ts so they can be tuned against
 * the recorded distribution instead of being scattered here.
 */
export function confidenceFromProbability(
  probability: number | null,
  env: Record<string, string | undefined>,
  name: DecisionName,
): Classification["confidence"] {
  if (probability === null) return "low";
  if (clearsThreshold({ type: "choice", confidence: probability }, name, env)) {
    // A cleared threshold is the "high" band. `medium` is reserved
    // for an answer that landed above the unknown fallback but
    // below the policy line, so the three bands stay distinct.
    return probability >= 0.85 ? "high" : "medium";
  }
  return "low";
}

// Classifier-specific knobs.
const CLASSIFY_MAX_FILE_NAMES = 200;

// defaultClassify is the production implementation.
//
// Steps:
//   1. Read the review scope (BOOP-358): the changed-file list and
//      the range it was computed over. The scope owns the file set —
//      the classifier does not derive one of its own.
//   2. Read a shortstat via `git diff` (no tools, just execFile). The
//      decision needs names + counts; the full diff is not necessary.
//   3. Send one Decisions request carrying both questions.
//   4. Read the typed answers: pr_type → the type, skills' top
//      probabilities → the ranked list, the pr_type confidence →
//      the high|medium|low field.
//
// Failure modes that fall through to the unknown fallback:
//   - the scope could not be resolved (clone repo missing, base
//     unresolvable)
//   - the decisions module is disabled
//   - the decision call throws (network, OpenRouter 5xx, abort,
//     open breaker)
//   - pr_type clears no threshold, or names a type we did not ask
//     for
export async function defaultClassify(
  ctx: Ctx,
  deps: Deps,
): Promise<Classification> {
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    return unknownClassification();
  }
  const fingerprint = await readDiffFingerprint(ctx, deps, scope);
  if (!fingerprint) {
    return unknownClassification();
  }
  const env = deps.env ?? {};
  if (!isDecisionEnabled("pr_type", env)) {
    deps.log?.("classify", "decisions disabled; defaulting to unknown");
    return unknownClassification();
  }

  const decide = await resolveDecider(deps, {
    model: ctx.decisionModel ?? null,
    sessionId: ctx.jobName ?? null,
  }, deps.fetch);

  let response: DecisionsResponse;
  try {
    response = await decide(
      { state: fingerprint, questions: buildClassifyQuestions() },
      { env, log: deps.log, decisionName: "pr_type" },
    );
  } catch (err) {
    deps.log?.("classify", "decision call failed; defaulting to unknown", {
      err: String(err instanceof Error ? err.message : err),
    });
    return unknownClassification();
  }

  const prTypeAnswer = response.answers.pr_type;
  const type = readPrType(
    prTypeAnswer?.type === "choice" ? prTypeAnswer : undefined,
  );
  if (!type) {
    deps.log?.("classify", "no usable pr_type answer; defaulting to unknown", {
      answer: prTypeAnswer ? String((prTypeAnswer as { choice?: unknown }).choice) : "absent",
    });
    return unknownClassification();
  }
  const probability = answerProbability(prTypeAnswer);
  if (probability === null || !clearsThreshold(prTypeAnswer, "pr_type", env)) {
    // A low-confidence answer is a real answer, not an error, so
    // it is logged as such — an operator tuning the threshold
    // needs to tell the two apart.
    deps.log?.("classify", "pr_type answer below threshold; defaulting to unknown", {
      type,
      probability,
    });
    return unknownClassification();
  }

  const confidence = confidenceFromProbability(probability, env, "pr_type");
  // An `unknown` verdict at high confidence still marks the run
  // degraded: the dispatch ran the conservative pool.
  const degraded = confidence === "low" || type === "unknown";
  const skillsAnswer = response.answers.skills;
  const ranked =
    rankSkillsByProbability(
      skillsAnswer?.type === "choice" ? skillsAnswer.probabilities : undefined,
      dispatchCeiling(),
    ) ??
    (type !== "unknown" ? defaultRankedForType(type) : null) ??
    defaultRankedForType("unknown");
  deps.decideLensTelemetry?.push(decisionLensRow("pr_type", response));
  return { type, confidence, ranked, degraded };
}

// DiffFingerprint is the cheap summary of the diff the
// classifier needs to make a routing decision. Filenames
// + a shortstat (files changed / insertions / deletions)
// is enough; the full diff text would balloon the prompt
// and the model does not need it.
export type DiffFingerprint = {
  title: string;
  files: string[];
  shortstat: string;
};

/**
 * BOOP-358: the filenames come from the review scope, not from a
 * second `git diff --name-only` here. The scope owns the changed-file
 * set; the classifier reads it. That also means the merge-base
 * recovery lives with the scope, in `diff_scope.ts` — the classifier
 * no longer deepens a clone to get a file list.
 */
export async function readDiffFingerprint(
  ctx: Ctx,
  deps: Deps,
  scope: DiffScope,
): Promise<DiffFingerprint | null> {
  // The repo dir comes from the same slice the scope used, so a
  // scope that resolved through `ctx.repoDir` (the local run path)
  // does not leave the classifier without one.
  const repoDir = scopeDepsFrom(deps, ctx).repoDir;
  const execFile = deps.execFile;
  if (!repoDir || typeof execFile !== "function") {
    return null;
  }
  const title = (ctx.prTitle || "").trim();
  const files = scope.changedFiles;
  let shortstat = "";
  try {
    const { stdout: statOut } = await execFile(
      "git",
      ["diff", "--shortstat", scope.range],
      { cwd: repoDir, maxBuffer: 1024 },
    );
    shortstat = statOut.trim();
  } catch (err) {
    // shortstat failure is non-fatal — the filenames alone
    // are enough for the classifier to make a guess. Log so
    // an operator can distinguish "no diff stats available"
    // from "we didn't ask for them".
    deps.log?.("classify", "git diff --shortstat failed; proceeding with filenames only", {
      err: String(err instanceof Error ? err.message : err),
    });
    shortstat = "";
  }
  return { title, files: files.slice(0, CLASSIFY_MAX_FILE_NAMES), shortstat };
}
