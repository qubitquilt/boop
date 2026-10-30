// PR grounding narrative (BOOP-PR-META).
//
// The narrative is the per-PR analysis that lives ABOVE the
// head-SHA run dir, in the meta dir:
//
//   $BOOP_HOME/reviews/<org>-<repo>/<pr#>/meta/pr-narrative.md
//
// It exists so every review of the same PR starts from the same
// base: intent (what the PR is attempting, confirmed in code),
// classification (the expert-routing decision), a change map,
// and the running thread of prior-review conclusions. Without
// it, each re-review re-derives all of that from scratch —
// slower, and a fresh hallucination surface every run.
//
// Lifecycle:
//   - First review:  author from scratch (title/body + diff).
//   - headSha moved: AMEND — the prior narrative is the base,
//     the new commit range adds to it. Established facts are
//     preserved; only what the new commits justify is added.
//   - headSha same:  reuse verbatim. Zero LLM cost, and the
//     classify sub-stage short-circuits off the stored
//     classification.
//
// File format: JSON frontmatter + markdown body.
//
//   ---
//   { "authoredAgainstSha": "...", "classification": {...},
//     "updatedAt": "...", "reviewId": "..." }
//   ---
//   <narrative markdown>
//
// Local-flow only: when ctx.prMetaDir is unset (production K8s
// runs), every function here degrades to a no-op and the
// pipeline behaves exactly as before.

import fs from "node:fs/promises";
import path from "node:path";

import type { Ctx, Deps, Classification } from "../types.ts";
import { assertSafeSha } from "./security.ts";
import {
  RANGE_UNAVAILABLE,
  establishedScopeRange,
  scopeDepsFrom,
  scopeForRun,
} from "./diff_scope.ts";
import { stripOpenRouterPrefix } from "./openrouter.ts";
import { untrustedDelimiters, wrapUntrusted } from "./prompt_parts.ts";
import { buildAgentTools, toolsAvailable } from "./tools.ts";

// The narrative is grounding, not a findings dump. 12k chars is
// roughly 8–10 reviews' worth of accumulated thread at the
// target verbosity; the amend prompt is told to be terse.
const MAX_NARRATIVE_CHARS = 12_000;

// Single LLM call with tools (the walkthrough's tool set).
const NARRATIVE_TIMEOUT_MS_WITH_TOOLS = 10 * 60 * 1000;
const NARRATIVE_TIMEOUT_MS_NO_TOOLS = 60_000;

export const NARRATIVE_FILENAME = "pr-narrative.md";

export type StoredNarrative = {
  text: string;
  authoredAgainstSha: string;
  classification?: Classification;
  updatedAt?: string;
  reviewId?: string;
};

// usableClassification narrows a stored classification to the
// shape the pipeline can act on: an object carrying non-empty
// string `type` and `confidence`. Anything else — a JSON string
// (the receiver served classification double-encoded before
// BOOP-456 fixed the prior_summary round-trip), an object
// missing its fields, an empty type — reads as absent, so the
// caller falls through to a fresh classify instead of carrying
// `{ type: undefined, confidence: undefined }` into
// state.classification and rendering "undefined (undefined
// confidence)" on the status thread. The original object is
// returned rather than a stripped copy so `ranked`/`degraded`
// survive the round-trip.
export function usableClassification(value: unknown): Classification | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const c = value as Partial<Classification>;
  if (typeof c.type !== "string" || c.type === "") return undefined;
  if (typeof c.confidence !== "string" || c.confidence === "") return undefined;
  return c as Classification;
}

// --- Frontmatter --------------------------------------------------------

type Frontmatter = {
  authoredAgainstSha?: string;
  classification?: Classification;
  updatedAt?: string;
  reviewId?: string;
};

function parseFrontmatter(raw: string): { fm: Frontmatter; text: string } | null {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  try {
    const fm = JSON.parse(m[1] ?? "") as Frontmatter;
    if (typeof fm !== "object" || fm === null) return null;
    return { fm, text: m[2] ?? "" };
  } catch {
    return null;
  }
}

function renderFrontmatter(fm: NonNullable<Frontmatter>): string {
  return `---\n${JSON.stringify(fm, null, 2)}\n---\n`;
}

// --- Read ---------------------------------------------------------------

// readNarrative loads and validates the stored narrative. Returns
// null on any problem (no meta dir, no file, bad frontmatter,
// missing sha, empty body) — the caller then authors fresh. A
// corrupt narrative never blocks a review.
export async function readNarrative(
  metaDir: string | undefined,
): Promise<StoredNarrative | null> {
  if (!metaDir) return null;
  let raw: string;
  try {
    raw = await fs.readFile(path.join(metaDir, NARRATIVE_FILENAME), "utf8");
  } catch {
    return null;
  }
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  const text = parsed.text.trim();
  const sha = parsed.fm.authoredAgainstSha;
  if (!text || !sha) return null;
  return {
    text,
    authoredAgainstSha: sha,
    // A stored classification that does not read as an object is
    // absent, not `undefined`-fielded garbage: the classify
    // sub-stage then classifies fresh and the fresh value writes
    // back over the corrupt one on the next save.
    classification: usableClassification(parsed.fm.classification),
    updatedAt: parsed.fm.updatedAt,
    reviewId: parsed.fm.reviewId,
  };
}

// --- Write --------------------------------------------------------------

// writeNarrative is atomic (temp file + rename) so a crash
// mid-write never strands a half narrative that would parse
// as frontmatter-less and get re-authored next run.
export async function writeNarrative(
  metaDir: string,
  narrative: StoredNarrative,
): Promise<void> {
  await fs.mkdir(metaDir, { recursive: true });
  const fm: Frontmatter = {
    authoredAgainstSha: narrative.authoredAgainstSha,
    classification: narrative.classification,
    updatedAt: new Date().toISOString(),
    reviewId: narrative.reviewId,
  };
  const body = `${renderFrontmatter(fm)}\n${narrative.text.trim()}\n`;
  const target = path.join(metaDir, NARRATIVE_FILENAME);
  const tmp = `${target}.tmp-${process.pid}`;
  await fs.writeFile(tmp, body, "utf8");
  await fs.rename(tmp, target);
}

// --- Prompt building ----------------------------------------------------

// narrativeDiffContext gathers the cheap diff summary (filenames
// + shortstat) the narrative call needs. Best-effort: a failure
// returns null and the caller falls back to authoring from
// title/body alone (same contract as classify's fingerprint).
async function diffContext(
  ctx: Ctx,
  deps: Deps,
): Promise<{ range: string; files: string[]; shortstat: string } | null> {
  // BOOP-358: the scope owns the changed-file set. The narrative
  // reads it instead of asking git for a list of its own.
  const scopeDeps = scopeDepsFrom(deps, ctx);
  const scope = await scopeForRun(ctx, scopeDeps);
  const repoDir = scopeDeps.repoDir;
  const execFile = deps.execFile;
  if (!scope || !repoDir || typeof execFile !== "function") return null;
  const range = scope.range;
  const files = scope.changedFiles;
  let shortstat = "";
  try {
    const { stdout } = await execFile("git", ["diff", "--shortstat", range], {
      cwd: repoDir,
      maxBuffer: 1024,
    });
    shortstat = stdout.trim();
  } catch {
    shortstat = "";
  }
  return { range, files: files.slice(0, 200), shortstat };
}

function toolBlock(ctx: Ctx, deps: Deps): string[] {
  if (!toolsAvailable(ctx, deps)) {
    return [
      "# Note",
      "",
      "No tools are available in this completion. Work from the",
      "diff summary below; ground every claim in the listed files",
      "or mark the claim as unconfirmed.",
    ];
  }
  return [
    "# Tools",
    "",
    "You have a small agent tool set: `run_command`, `read_file`,",
    "`git_diff <range>`. Use them to CONFIRM claims against the",
    "actual code before writing them — an unconfirmed claim must",
    "be marked `(unconfirmed)`. Do not emit raw tool-call JSON in",
    "your final response.",
  ];
}

// buildAuthorPrompt: first review. Establish the narrative.
export function buildAuthorPrompt(ctx: Ctx, deps: Deps): string {
  const dc = diffContextCache.get(ctx);
  const files = dc?.files ?? [];
  const shortstat = dc?.shortstat ?? "";
  // Only an established scope names a range here. A degraded scope
  // prints the sentinel, not the coordinate range the run refused.
  const range = dc?.range ?? establishedScopeRange(ctx) ?? RANGE_UNAVAILABLE;
  const title = (ctx.prTitle || "").trim() || "(no title)";
  const body = (ctx.prBody || "").trim() || "(no PR description)";
  // One marker pair for the title and the description, chosen
  // against both: a title that carried the description's marker would
  // leave the model two open markers to pair up.
  const delimiters = untrustedDelimiters(`${title}\n${body}`);
  return [
    "# Task",
    "",
    "Write the grounding narrative for this pull request. The",
    "narrative is the PERMANENT analysis base every review of",
    "this PR will start from — including future re-reviews that",
    "will AMEND it instead of rewriting it. Write it to last.",
    "",
    "Structure (use these exact headings):",
    "",
    "## Intent",
    "What the PR is attempting, in 2–4 sentences. Confirm every",
    "claim against the diff; mark what you could not confirm.",
    "",
    "## Change map",
    "One bullet per logical change group: files touched, what",
    "changed, and why it matters. Group by intent, not by file.",
    "",
    "## Key invariants",
    "The contracts/behaviors this PR establishes or relies on,",
    "with file references. These are what future re-reviews must",
    "not contradict.",
    "",
    "## Open questions",
    "What remains unverified. Empty is fine.",
    "",
    ...toolBlock(ctx, deps),
    "",
    "# Diff range",
    "",
    "```",
    `range: ${range}`,
    `working_directory: ${deps.paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    "# PR title",
    "",
    wrapUntrusted(title, delimiters),
    "",
    "# PR description",
    "",
    wrapUntrusted(body, delimiters),
    "",
    "# Changed files",
    "",
    files.length > 0 ? files.join("\n") : "(unavailable)",
    "",
    "# Diff summary",
    "",
    shortstat || "(unavailable)",
    "",
    "# Rules",
    "",
    "- Every factual claim must be confirmed in the code or",
    "  marked `(unconfirmed)`.",
    "- Be terse. Aim for 300–600 words.",
    "- Do not include review findings or quality judgments —",
    "  this describes WHAT the PR does, not whether it is good.",
    "- Output only the narrative markdown. No preamble.",
  ].join("\n");
}

// buildAmendPrompt: re-review at a new head. The prior narrative
// is the base; the new commit range amends it.
export function buildAmendPrompt(
  ctx: Ctx,
  deps: Deps,
  prior: StoredNarrative,
): string {
  const dc = diffContextCache.get(ctx);
  const files = dc?.files ?? [];
  const shortstat = dc?.shortstat ?? "";
  // Only an established scope names a range here. A degraded scope
  // prints the sentinel, not the coordinate range the run refused.
  const range = dc?.range ?? establishedScopeRange(ctx) ?? RANGE_UNAVAILABLE;
  const prevSha = ctx.previousHeadSha || prior.authoredAgainstSha;
  const title = (ctx.prTitle || "").trim() || "(no title)";
  // One marker pair for the title and the established narrative,
  // chosen against both: a title that carried the narrative's marker
  // would leave the model two open markers to pair up.
  const delimiters = untrustedDelimiters(`${title}\n${prior.text}`);
  return [
    "# Task",
    "",
    "AMEND the grounding narrative below. This PR was previously",
    "reviewed and its narrative established the analysis base.",
    `New commits have landed (${prevSha?.slice(0, 12)} → ${ctx.prHeadSha.slice(0, 12)}).`,
    "Your job is to fold the new commits into the established",
    "narrative — NOT to rewrite it.",
    "",
    "Preserve verbatim:",
    "- The structure (## Intent / ## Change map / ## Key",
    "  invariants / ## Open questions).",
    "- Every established fact the new commits do not contradict.",
    "",
    "Add or update:",
    "- What the new commits change (new change-map bullets,",
    "  updated invariants, resolved open questions).",
    "- The Intent section if the PR's purpose shifted.",
    "",
    "If the new commits contradict an established fact, replace",
    "it and note the revision inline: `(revised <sha-short>:",
    "reason)`.",
    "",
    ...toolBlock(ctx, deps),
    "",
    "# Diff range (new commits only)",
    "",
    "```",
    `range: ${range}`,
    `working_directory: ${deps.paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    "# PR title",
    "",
    wrapUntrusted(title, delimiters),
    "",
    "# Changed files (new commits only)",
    "",
    files.length > 0 ? files.join("\n") : "(unavailable)",
    "",
    "# Diff summary",
    "",
    shortstat || "(unavailable)",
    "",
    "# Established narrative (the base — amend this)",
    "",
    wrapUntrusted(prior.text, delimiters),
    "",
    "# Rules",
    "",
    "- Same rules as authoring: claims confirmed in code or",
    "  marked `(unconfirmed)`; terse; no review findings.",
    "- Output only the full amended narrative markdown.",
  ].join("\n");
}

// Module-level handoff for the diff context: generateNarrative
// computes it once and the prompt builders read it. This is a
// deliberate scoped side channel — the prompt builders are pure
// string functions in tests.
const diffContextCache = new WeakMap<Ctx, { range: string; files: string[]; shortstat: string }>();

// --- LLM calls ----------------------------------------------------------

async function callNarrativeLlm(
  prompt: string,
  ctx: Ctx,
  deps: Deps,
): Promise<string | null> {
  const model =
    deps.walkthroughModel ||
    (ctx.agentSettings ? null : null) ||
    stripOpenRouterPrefix(ctx.openrouterModel || "");
  if (!model) return null;
  const toolsOn = toolsAvailable(ctx, deps);
  const callOpenRouterFn =
    deps.callOpenRouter || (await import("./openrouter.ts")).callOpenRouter;
  try {
    const result = await callOpenRouterFn(prompt, {
      stage: "narrate",
      ...deps,
      model,
      timeoutMs:
        ctx.walkthroughTimeoutMs ||
        (toolsOn ? NARRATIVE_TIMEOUT_MS_WITH_TOOLS : NARRATIVE_TIMEOUT_MS_NO_TOOLS),
      ...(toolsOn ? { tools: buildAgentTools(ctx, deps) } : {}),
    });
    const text = (result?.text || "").trim();
    return text || null;
  } catch (err) {
    deps.log?.("pr-narrative", "llm call failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

// --- Entry point --------------------------------------------------------

export type GenerateNarrativeResult = {
  narrative: StoredNarrative;
  mode: "authored" | "amended";
};

// generateNarrative authors or amends the narrative. Throws when
// the LLM call fails or returns nothing — the caller (the
// sub-stage) decides whether that is fatal (it is not: the
// pipeline degrades to today's behavior).
export async function generateNarrative(
  ctx: Ctx,
  deps: Deps,
  prior: StoredNarrative | null,
): Promise<GenerateNarrativeResult | null> {
  const dc = await diffContext(ctx, deps);
  if (!dc) return null;
  diffContextCache.set(ctx, dc);
  const prompt = prior ? buildAmendPrompt(ctx, deps, prior) : buildAuthorPrompt(ctx, deps);
  const text = await callNarrativeLlm(prompt, ctx, deps);
  if (!text) return null;
  const narrative: StoredNarrative = {
    text: text.slice(0, MAX_NARRATIVE_CHARS),
    authoredAgainstSha: ctx.prHeadSha,
  };
  return { narrative, mode: prior ? "amended" : "authored" };
}

// --- Prompt block -------------------------------------------------------

/**
 * narrativeUntrustedText is the variable text this block emits: the
 * head SHA in the byline and the narrative body. The byline is read
 * from a stored narrative file that outlives the run, so it is in the
 * inventory beside the text rather than trusted by shape. The caller
 * that picks the prompt's one marker pair scans this text.
 */
export function narrativeUntrustedText(
  narrative: StoredNarrative | null | undefined,
): string {
  if (!narrative) return "";
  return [narrative.authoredAgainstSha, narrative.text].join("\n");
}

// renderNarrativeBlock is the prompt-facing form of the narrative
// (the prNarrativeBlock the narrator + experts see). Empty string
// when there is no narrative. `delimiters` is required: the prompt's
// one marker pair, chosen by the caller against every block's
// content. This block does not pick a pair of its own.
export function renderNarrativeBlock(
  narrative: StoredNarrative | null | undefined,
  delimiters: { open: string; close: string },
): string {
  if (!narrative || !narrative.text) return "";
  return [
    "### Established PR narrative",
    "",
    `_(authored against ${narrative.authoredAgainstSha.slice(0, 12)}; the common analysis base for this PR — refine, do not contradict, unless the diff justifies it)_`,
    "",
    // The narrative is authored from the PR, so it is PR-derived
    // content: it re-enters every later re-review, and it has to
    // carry the framing with it.
    wrapUntrusted(narrative.text, delimiters),
  ].join("\n");
}

// shaGuard re-asserts the head SHA shape before it is written
// into frontmatter (defense in depth; ctx.prHeadSha passed
// assertSafeSha at config load, but the narrative file outlives
// the run).
export function shaGuard(sha: string): string {
  return assertSafeSha("PR_HEAD_SHA", sha);
}
