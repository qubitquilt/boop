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
import { reviewRange } from "./security.ts";
import { stripOpenRouterPrefix } from "./openrouter.ts";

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
    return { type: "unknown", confidence: "low" };
  }
  const range = reviewRange(ctx);
  if (!range) {
    return { type: "unknown", confidence: "low" };
  }
  const fingerprint = await readDiffFingerprint(ctx, deps, range);
  if (!fingerprint) {
    return { type: "unknown", confidence: "low" };
  }
  const prompt = buildClassifyPrompt(fingerprint);
  const callOpenRouterFn = deps.callOpenRouter || ((await import("./openrouter.ts")).callOpenRouter);
  let text = "";
  try {
    const callResult = await callOpenRouterFn(prompt, {
      ...deps,
      model,
      timeoutMs: CLASSIFY_TIMEOUT_MS,
    });
    text = (callResult?.text || "").trim();
  } catch (err) {
    deps.log?.("classify", "llm call failed; defaulting to unknown", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { type: "unknown", confidence: "low" };
  }
  if (!text) {
    deps.log?.("classify", "empty response; defaulting to unknown");
    return { type: "unknown", confidence: "low" };
  }
  const type = normalizeClassification(text);
  // Confidence heuristic:
  //   - verbatim from PR_TYPES (LLM returned the exact word
  //     we asked for): high
  //   - normalized from a fuzzy keyword match: medium
  //     ("the LLM got it right but used different wording")
  //   - "unknown" (no signal): low
  const verbatim = (PR_TYPES as readonly string[]).includes(text.trim().toLowerCase());
  const confidence = type === "unknown" ? "low" : (verbatim ? "high" : "medium");
  return { type, confidence };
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
    return null;
  }
  try {
    const { stdout: statOut } = await execFile(
      "git",
      ["diff", "--shortstat", range],
      { cwd: repoDir, maxBuffer: 1024 },
    );
    shortstat = statOut.trim();
  } catch {
    // shortstat failure is non-fatal — the filenames alone
    // are enough for the classifier to make a guess.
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
  return [
    "# Task",
    "",
    "You are routing a pull-request review. Read the title,",
    "the changed files, and the shortstat summary, then",
    "respond with EXACTLY ONE WORD — one of:",
    "",
    "  feature    a new capability (new endpoint, new env",
    "             var, new export, new UI surface)",
    "  bug-fix    a fix to broken or unsafe existing behaviour",
    "  refactor   a non-functional restructuring of existing code",
    "  docs       documentation or comment-only changes",
    "  test-only  adds or changes tests only; no production code",
    "  infra      build / CI / deploy / dependency changes",
    "  unknown    none of the above; you are not confident",
    "",
    "Reply with the single word. No prose, no punctuation,",
    "no JSON, no quotes. Just the word.",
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
