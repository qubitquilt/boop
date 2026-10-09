// PR classifier.
//
// QUB-94: identify the PR type so the dispatch sub-stage
// (QUB-95) can pick the right experts. The classifier is
// the first sub-stage inside the `sniff` macro-stage's
// sub-workflow. It runs before the LLM-powered dispatch /
// gather / narrate pipeline.
//
// BOOP-337: the classifier asks the Decisions API (Jev) two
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
import { reviewRange, assertSafeRef, assertSafeSha } from "./security.ts";
import {
  SKILLS,
  SKILL_NAMES,
  MAX_DISPATCH_SKILLS,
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

// defaultRankedForType derives the skill priority list from the
// PR-type default rankings. The classifier's ranked list wins
// when present; this is the mechanical fallback (same
// "never block the run" contract as the unknown-type fallback).
// Order = dispatch priority: pickExperts takes the top
// MAX_DISPATCH_SKILLS (3) entries, so three names is the
// useful length.
export function defaultRankedForType(type: string): string[] {
  const pool = PR_TYPE_DEFAULT_POOLS[type] ?? PR_TYPE_DEFAULT_POOLS["unknown"]!;
  return [...pool];
}

// PR-type → default skill ranking. Each list names the three
// most relevant skills for the type; every entry must exist in
// the registry (classify.test.ts asserts this so a rename that
// misses the pool fails CI).
export const PR_TYPE_DEFAULT_POOLS: Record<string, string[]> = {
  // A fix to broken behaviour: did the fix reintroduce the bug
  // via a fallback, does the end-to-end scenario work, and does
  // a test actually protect the regression.
  "bug-fix": ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"],
  // A new capability: consumer-facing surface, failure paths,
  // and the tests protecting it.
  "feature": ["api-surface", "unhandled-failures", "test-gap-taxonomy"],
  // A non-functional restructuring: responsibilities, size and
  // branching, and how the next reader experiences the code.
  "refactor": ["mixed-responsibilities", "complexity-hotspots", "naming-clarity"],
  // Prose changes: light passes only.
  "docs": ["naming-clarity", "clarity-patterns", "magic-values"],
  // Tests-only: are the assertions real, are the gaps
  // categorised, do skips hide unverified paths.
  "test-only": ["assertion-intent", "test-gap-taxonomy", "conditional-test-absence"],
  // Build / CI / deploy / dependency changes: resilience of the
  // touched wiring, dispatch change cost, and how testable the
  // new wiring is.
  "infra": ["recovery-resilience", "conditional-dispatch", "dependency-testability"],
  // Conservative default when the type is unknown.
  "unknown": ["mixed-responsibilities", "silent-fallbacks", "naming-clarity"],
};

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
// These are the same strings the old prompt rendered as its menu,
// so the skill catalog stays the single source of truth.
const SKILL_CRITERIA: Record<string, string> = Object.fromEntries(
  SKILL_NAMES.map((name) => [name, SKILLS[name]?.description ?? name]),
);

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
      instructions: `Which review skills should run on this pull request? Pick the single most important one. The dispatcher picks up to ${MAX_DISPATCH_SKILLS} of the most important skills, so prefer the checklist this PR cannot be reviewed without over a broader or safer-sounding one.`,
      criteria: SKILL_CRITERIA,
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
//   1. Compute the diff range from ctx (reuse the review's
//      own range — same base/head + previous-head logic).
//   2. Read the changed-file list + a shortstat via `git diff`
//      (no tools, just execFile). The decision needs names +
//      counts; the full diff is not necessary.
//   3. Send one Decisions request carrying both questions.
//   4. Read the typed answers: pr_type → the type, skills' top
//      probabilities → the ranked list, the pr_type confidence →
//      the high|medium|low field.
//
// Failure modes that fall through to the unknown fallback:
//   - git diff fails (clone repo missing, range invalid)
//   - the decisions module is disabled
//   - the decision call throws (network, OpenRouter 5xx, abort,
//     open breaker)
//   - pr_type clears no threshold, or names a type we did not ask
//     for
export async function defaultClassify(
  ctx: Ctx,
  deps: Deps,
): Promise<Classification> {
  const range = reviewRange(ctx);
  if (!range) {
    return unknownClassification();
  }
  const fingerprint = await readDiffFingerprint(ctx, deps, range);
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
      { env, log: deps.log },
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
      MAX_DISPATCH_SKILLS,
    ) ??
    (type !== "unknown" ? defaultRankedForType(type) : null) ??
    defaultRankedForType("unknown");
  deps.decideLensTelemetry?.push(decisionLensRow("pr_type", response, ctx.decisionModel ?? null));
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

// ensureMergeBase ensures `git diff <baseRef>...<headSha>` can resolve
// a merge base inside the local clone. The runner's clone stage
// (apps/runner/src/lib/git.ts) fetches per-ref at depth=200 for
// speed, which leaves the clone unable to find the merge base on
// a branch whose shallow history does not include the common
// ancestor with the base ref. Without a merge base, `git diff
// <range>` fails with `fatal: <range>: no merge base` and the
// classifier falls back to `{type: "unknown", confidence: "low"}` —
// collapsing the dispatcher's expert pool to the two-lens default
// on every shallow-cloned PR.
//
// The fix is to deepen the base ref on demand the first time the
// classifier walks the diff. `git fetch --depth=<n> origin <ref>`
// extends the local shallow boundary to that depth from the ref;
// combined with the head sha already in the object store, the merge
// base resolves. We pick a depth that comfortably covers any
// realistic fork-off point (500 commits) so a long-lived fork branch
// does not retrigger this fixup.
//
// The fetch is bounded by the same `diff` budget as the classifier
// itself (it is best-effort: if the fetch fails — auth, 404 on a
// deleted ref, network — we fall through to the existing `git diff`
// attempt, which will fail in the same way it does today and the
// classifier returns unknown). The fetch only runs when the diff
// fails with the merge-base error, so a normal PR does not pay the
// cost.
const MERGE_BASE_FETCH_DEPTH = 500;
const MERGE_BASE_FETCH_TIMEOUT_MS = 60_000;

async function ensureMergeBase(
  ctx: Ctx,
  deps: Deps,
  repoDir: string,
  err: unknown,
): Promise<boolean> {
  // Only fetch on the specific failure shapes we can fix. The
  // shallow-clone scenario (a stacked PR whose base ref is a
  // remote branch the runner never fetched) produces
  // `fatal: ambiguous argument '<ref>...<sha>': unknown
  // revision or path not in the working tree` from
  // `git diff`. The pre-fix behavior also logged `no merge
  // base` for some git versions, so we still match it. Other
  // git errors (auth, missing file, bad range) are unchanged.
  const msg = err instanceof Error ? err.message : String(err);
  const recoverable =
    /no merge base/i.test(msg) ||
    /unknown revision/i.test(msg) ||
    /ambiguous argument/i.test(msg);
  if (!recoverable) {
    return false;
  }
  if (!ctx.prBaseRef || !ctx.prHeadSha) {
    return false;
  }
  // Defense in depth: assertSafeRef already vetted ctx.prBaseRef
  // when reviewRange built the diff string. Re-asserting here
  // costs nothing and protects against a future Ctx mutation.
  let baseRef: string;
  let headSha: string;
  try {
    baseRef = assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
    headSha = assertSafeSha("PR_HEAD_SHA", ctx.prHeadSha);
  } catch {
    return false;
  }
  try {
    // Deepen BOTH refs. The boop-210 incident (2026-08-29): the
    // base-ref-only fetch extended `origin/main` to depth 500, but
    // the head SHA's own shallow boundary (200 commits from cloneRepo)
    // still clipped the head's history. The merge base sits at the
    // intersection of both ref chains — fetching the base alone leaves
    // the head half-clipped and the merge base stays unreachable.
    // Fetching the head SHA at the same depth brings its history up
    // to meet the base.
    await deps.execFile!(
      "git",
      [
        "fetch",
        "--depth",
        String(MERGE_BASE_FETCH_DEPTH),
        "origin",
        baseRef,
        headSha,
      ],
      { cwd: repoDir, timeout: MERGE_BASE_FETCH_TIMEOUT_MS },
    );
    deps.log?.("classify", "merge-base fetch succeeded", { baseRef, headSha });
    return true;
  } catch (fetchErr) {
    deps.log?.("classify", "merge-base fetch failed", {
      baseRef,
      headSha,
      err: String(fetchErr instanceof Error ? fetchErr.message : fetchErr),
    });
    return false;
  }
}

export async function readDiffFingerprint(
  ctx: Ctx,
  deps: Deps,
  range: string,
): Promise<DiffFingerprint | null> {
  const repoDir = deps.paths?.repoDir;
  const execFile = deps.execFile;
  if (!repoDir || typeof execFile !== "function") {
    return null;
  }
  const title = (ctx.prTitle || "").trim();
  let files: string[] = [];
  let shortstat = "";
  try {
    const { stdout: namesOut } = await execFile(
      "git",
      ["diff", "--name-only", range],
      { cwd: repoDir, maxBuffer: 1 << 20 },
    );
    files = namesOut.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (err) {
    deps.log?.("classify", "git diff --name-only failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    // Shallow-clone recovery: when the diff fails because the
    // local clone's depth does not include the merge base, deepen
    // the base ref and retry once. If the recovery fetch also
    // fails, fall through to the unknown-type fallback (same
    // shape as the pre-fix behavior). The recovery only fires on
    // the specific merge-base failure so a normal run does not
    // pay the fetch cost.
    const recovered = await ensureMergeBase(ctx, deps, repoDir, err);
    if (!recovered) {
      return null;
    }
    try {
      const { stdout: namesOut } = await execFile(
        "git",
        ["diff", "--name-only", range],
        { cwd: repoDir, maxBuffer: 1 << 20 },
      );
      files = namesOut.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch (retryErr) {
      deps.log?.("classify", "git diff --name-only retry failed", {
        err: String(retryErr instanceof Error ? retryErr.message : retryErr),
      });
      return null;
    }
  }
  try {
    const { stdout: statOut } = await execFile(
      "git",
      ["diff", "--shortstat", range],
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

