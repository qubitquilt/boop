// PR classifier.
//
// QUB-94: identify the PR type so the dispatch sub-stage
// (QUB-95) can pick the right experts. The classifier is
// the first sub-stage inside the `sniff` macro-stage's
// sub-workflow. It runs before the LLM-powered dispatch /
// gather / narrate pipeline.
//
// The classifier is a small OpenRouter SDK chat completion
// with a 1-shot prompt: PR title + changed file list + a
// `git diff --shortstat` summary → one PR-type word. The
// model's reply is normalized to a known bucket
// (`normalizeClassification`) so the dispatcher's mapping
// never sees a surprise. On any failure (LLM error, empty
// reply, time-out, normalization miss) the classifier falls
// back to `{ type: "unknown", confidence: "low" }` so the
// dispatcher picks the default expert pool. The fallback
// must not block the run — classification is a routing
// decision, not a correctness gate.
//
// The classifier uses `ctx.openrouterModel` directly (the
// cheap flash model that drives walkthroughs and mechanical
// experts). It does NOT use the agents.yaml expert routing
// because the classifier is the meta-stage that picks the
// experts — it should not be routed through a per-expert
// override. A future QUB ticket can add a
// `BOOP_AGENT_CLASSIFIER_MODEL` env var if operators want
// to route this call elsewhere.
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
import { stripOpenRouterPrefix } from "./openrouter.ts";
import {
  SKILLS,
  SKILL_NAMES,
  MAX_DISPATCH_SKILLS,
} from "./experts/registry.ts";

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

// Known skill names the ranked list may reference. The
// vocabulary is the registry (single source of truth for the
// skill catalog).
const KNOWN_EXPERTS: readonly string[] = SKILL_NAMES;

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

// normalizeRanked coerces the classifier's ranked expert list
// into a safe shape:
//   - entries snap to known expert names (fuzzy matches like
//     "regression hunter" or "errorhandling" map to the
//     registry name; unknown entries are dropped)
//   - duplicates are removed (first occurrence = highest
//     priority), order preserved
// Returns null when the raw value is not a usable array.
export function normalizeRanked(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const name = snapExpertName(entry);
    if (!name || out.includes(name)) continue;
    out.push(name);
    if (out.length >= KNOWN_EXPERTS.length) break;
  }
  return out.length > 0 ? out : null;
}

function snapExpertName(key: string): string | null {
  const v = key.trim().toLowerCase().replace(/[\s_-]+/g, "-");
  if ((KNOWN_EXPERTS as readonly string[]).includes(v)) return v;
  // Fuzzy pass: compare with all separators stripped so LLM
  // spellings like "errorhandling" or "regressionhunter"
  // still map to the registry name.
  const flat = v.replace(/-/g, "");
  for (const name of KNOWN_EXPERTS) {
    if (v.includes(name) || name.includes(v)) return name;
    if (name.replace(/-/g, "") === flat) return name;
  }
  return null;
}

// parseClassifyReply extracts `{ type, experts }` from the
// model's reply. The reply is asked to be a one-line JSON
// object, but a bare PR-type word (the pre-budget format)
// is still accepted so a model that ignored the JSON
// instruction degrades to the old behavior instead of
// falling to "unknown".
export function parseClassifyReply(
  text: string,
): { type: PrType; ranked: string[] | null } {
  const trimmed = (text || "").trim();
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        type?: unknown;
        experts?: unknown;
      };
      const type = normalizeClassification(
        typeof parsed.type === "string" ? parsed.type : "",
      );
      const ranked = normalizeRanked(parsed.experts);
      if (type !== "unknown" || ranked) {
        return { type, ranked };
      }
    } catch {
      // fall through to the bare-word path
    }
  }
  return { type: normalizeClassification(trimmed), ranked: null };
}

// Classifier-specific knobs. The classifier is a single
// chat completion; 30s is enough for a 1-shot prompt + a
// 200-byte reply. The classifier MUST stay fast — it is
// the first sub-stage of every multi-expert review and any
// time spent here adds directly to the wall clock.
const CLASSIFY_TIMEOUT_MS = 30_000;
const CLASSIFY_MAX_FILE_NAMES = 200;
const CLASSIFY_MAX_DIFF_LINES = 60;

// defaultClassify is the production implementation.
//
// Steps:
//   1. Compute the diff range from ctx (reuse the review's
//      own range — same base/head + previous-head logic).
//   2. Read the changed-file list + a shortstat via
//      `git diff` (no tools, just execFile). The model needs
//      names + counts; the full diff is not necessary.
//   3. Build the prompt: title + filenames + diff summary →
//      one PR-type word.
//   4. Call the model. Normalize the reply. Stamp
//      confidence: "high" for verbatim type, "low" for the
//      "unknown" fallback or any normalized-from-fuzzy
//      mapping.
//
// Failure modes that fall through to `{ type: "unknown",
// confidence: "low" }`:
//   - git diff fails (clone repo missing, range invalid)
//   - LLM call throws (network, OpenRouter 5xx, abort)
//   - LLM reply is empty
//   - Reply does not normalize to a known bucket
export async function defaultClassify(
  ctx: Ctx,
  deps: Deps,
): Promise<Classification> {
  // The classifier is the meta-stage that picks the
  // experts. It must not be routed through the agents.yaml
  // expert config. ctx.openrouterModel is the cheap
  // narrative default; that's the right choice here.
  const model = stripOpenRouterPrefix(ctx.openrouterModel || "");
  if (!model) {
    return { type: "unknown", confidence: "low", degraded: true };
  }
  const range = reviewRange(ctx);
  if (!range) {
    return { type: "unknown", confidence: "low", degraded: true };
  }
  const fingerprint = await readDiffFingerprint(ctx, deps, range);
  if (!fingerprint) {
    return { type: "unknown", confidence: "low", degraded: true };
  }
  const prompt = buildClassifyPrompt(fingerprint);
  const callOpenRouterFn = deps.callOpenRouter || ((await import("./openrouter.ts")).callOpenRouter);
  let text = "";
  try {
    const callResult = await callOpenRouterFn(prompt, {
      ...deps,
      model,
      stage: "classify",
      timeoutMs: CLASSIFY_TIMEOUT_MS,
      // Routing decision, not deep analysis. A reasoning model
      // left at default effort burns the entire 30s budget on
      // thinking tokens for a 500-token prompt (the 2026-09-08
      // local run: classify aborted at 30s → unknown fallback →
      // the whole review collapsed to the light expert panel).
      // Low effort + excluded reasoning keeps the call inside
      // the timeout; the classifier must stay fast.
      reasoning: { effort: "low", exclude: true },
    });
    text = (callResult?.text || "").trim();
  } catch (err) {
    deps.log?.("classify", "llm call failed; defaulting to unknown", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { type: "unknown", confidence: "low", degraded: true };
  }
  if (!text) {
    deps.log?.("classify", "empty response; defaulting to unknown");
    return { type: "unknown", confidence: "low", degraded: true };
  }
  const { type, ranked } = parseClassifyReply(text);
  // Confidence heuristic:
  //   - verbatim from PR_TYPES (LLM returned the exact word
  //     we asked for): high
  //   - normalized from a fuzzy keyword match: medium
  //     ("the LLM got it right but used different wording")
  //   - "unknown" (no signal): low
  const verbatim = (PR_TYPES as readonly string[]).includes(text.trim().toLowerCase());
  const confidence = type === "unknown" ? "low" : (verbatim ? "high" : "medium");
  // Any low-confidence classification means the dispatch ran
  // the light fallback panel — mark the classification
  // degraded so the narrate stage can say so and cap
  // confidence.
  const degraded = confidence === "low";
  const effectiveRanked =
    ranked ||
    (type !== "unknown" ? defaultRankedForType(type) : null) ||
    defaultRankedForType("unknown");
  return { type, confidence, ranked: effectiveRanked, degraded };
}

// DiffFingerprint is the cheap summary of the diff the
// classifier needs to make a routing decision. Filenames
// + a shortstat (files changed / insertions / deletions)
// is enough; the full diff text would balloon the prompt
// and the model does not need it.
type DiffFingerprint = {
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

async function readDiffFingerprint(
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

export function buildClassifyPrompt(fp: DiffFingerprint): string {
  const fileList = fp.files.length > 0 ? fp.files.join("\n") : "(no files)";
  // Cap the diff summary at a few lines so a noisy diff
  // does not blow up the prompt. The classifier only needs
  // the filenames + a count summary to make a routing
  // decision; full diff content is the experts' job.
  // The skill menu is one line per skill from the registry:
  // `name (effort) — description`. Dozens of skills at ~15
  // tokens each is ~500 tokens — cheap, and it lets the model
  // rank the 3 most relevant narrow skills instead of choosing
  // among a few broad ones.
  const menu = SKILL_NAMES.map((name) => {
    const s = SKILLS[name]!;
    return `- ${name} (${s.effort}) — ${s.description}`;
  }).join("\n");
  return [
    "# Task",
    "",
    "You are routing a pull-request review. Read the title,",
    "the changed files, and the shortstat summary, then",
    "respond with ONE LINE OF JSON with two keys:",
    "",
    "  type    one PR-type word:",
    "",
    '            "feature"    a new capability (new endpoint,',
    "                         new env var, new export, new UI",
    "                         surface)",
    '            "bug-fix"    a fix to broken or unsafe existing',
    "                         behaviour",
    '            "refactor"   a non-functional restructuring of',
    "                         existing code",
    '            "docs"       documentation or comment-only changes',
    '            "test-only"  adds or changes tests only; no',
    "                         production code",
    '            "infra"      build / CI / deploy / dependency changes',
    '            "unknown"    none of the above; you are not confident',
    "",
    `  experts ranked skill names, MOST IMPORTANT FIRST, up to`,
    `          ${MAX_DISPATCH_SKILLS}. The dispatcher runs the top`,
    `          ${MAX_DISPATCH_SKILLS} skills from your list. Each skill is a`,
    "          narrow checklist; pick the skills this PR cannot",
    "          be reviewed without. Effort (in parens) is the",
    "          skill's depth: spend high-effort slots on the",
    "          concerns that matter most for THIS PR.",
    "",
    "          The menu:",
    "",
    menu,
    "",
    'Reply with exactly one JSON object like',
    '  {"type": "bug-fix", "experts": ["silent-fallbacks", "scenario-walk", "test-gap-taxonomy"]}',
    "No prose, no markdown fences.",
    "",
    "# PR title",
    "",
    fp.title || "(no title)",
    "",
    "# Changed files",
    "",
    fileList,
    "",
    "# Diff summary",
    "",
    fp.shortstat || "(no diff stats)",
  ].join("\n");
}

// normalizeClassification coerces an arbitrary string to a
// known PR type. The real-LLM classifier path uses this so
// a model that returns "feature work" or "Bug fix" still
// maps to a known bucket. The check order matters: the more
// specific buckets run first so a fuzzy string like "add
// tests" lands in "test-only" rather than "feature" (the
// keyword "add" appears in both, but "test" is the
// disambiguator).
export function normalizeClassification(value: unknown): PrType {
  if (typeof value !== "string") return "unknown";
  const v = value.trim().toLowerCase();
  if ((PR_TYPES as readonly string[]).includes(v)) return v as PrType;
  if (v.includes("test")) return "test-only";
  if (v.includes("bug") || v.includes("fix")) return "bug-fix";
  if (v.includes("doc") || v.includes("readme")) return "docs";
  if (v.includes("infra") || v.includes("ci") || v.includes("build"))
    return "infra";
  if (v.includes("refactor") || v.includes("clean")) return "refactor";
  if (v.includes("feature") || v.includes("add") || v.includes("new"))
    return "feature";
  return "unknown";
}
