// PR walkthrough.
//
// The first stage of the multi-expert sub-workflow. Generates
// a human-readable walkthrough of the PR — what it does, why,
// and the surface area it touches — and hands it to the expert
// dispatch. The walkthrough is the single shared context all
// experts see; the per-expert lens file is the lens-specific
// checklist the expert walks the walkthrough through.
//
// The walkthrough runs as its own LLM call. When tools are
// available (the runner has the cloned repo on disk + a diff
// range), the walkthrough call enables the same agent tool
// set the experts and narrator use (`run_command`,
// `read_file`, `git_diff`). The 2026-08-28 qubitquilt/boop#214
// incident exposed the cost of a tool-less walkthrough: a
// capable model that could not see the diff fell back to
// writing "I can't read the diff from the provided range,
// please paste the diff" — a 197-char apology that the
// runner accepted as a successful walkthrough and forwarded
// as shared context to every downstream expert and the
// narrator. With tools, the walkthrough model can run
// `git_diff <range>` itself and ground the walkthrough in
// the actual diff.
//
// When tools are unavailable (no repo dir / no execFile),
// the walkthrough stays single-shot. The prompt in that
// mode asks for a brief orientation from the diff range
// only — title-equivalent information, not a full
// walkthrough.
//
// Output shape:
//   { walkthrough: string, telemetry: TelemetryShape }
// `walkthrough` is the LLM's response text. `telemetry` mirrors
// the OpenRouter SDK usage block; the dashboard data layer
// records it under the run row.
//
// The walkthrough is bounded. The prompt asks for ~10–20
// sentences. The output is then capped at MAX_WALKTHROUGH_CHARS
// as a defense against an LLM that runs long; the LLM is asked
// to be terse, not the runner.
//
// Refusal detection. A tool-enabled walkthrough that still
// apologises ("I can't read the diff", "please paste the
// diff", "the patch isn't included") is a sign the model
// cannot reach the tools or cannot ground the walkthrough.
// `looksLikeDiffRefusal` matches that exact shape (it is
// intentionally narrow — a real review never starts with
// these phrases) and the runner falls back to the
// placeholder so the experts and narrator see the same
// "(walkthrough unavailable — experts are reading the diff
// directly)" cue as a thrown LLM call. Silently passing
// through an apology would propagate the same failure
// downstream that the no-tools path used to produce.

import { buildTelemetry, rethrowIfPermanent402, stripOpenRouterPrefix } from "./openrouter.ts";
import { pickModel, pickTemperature } from "./agents_config.ts";
import { RANGE_UNAVAILABLE, establishedScopeRange } from "./diff_scope.ts";
import { untrustedDelimiters, wrapUntrusted } from "./prompt_parts.ts";
import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { verifyWalkthroughReferences } from "./walkthrough_verify.ts";
import type { Ctx, Deps, Telemetry } from "../types.ts";

const MAX_WALKTHROUGH_CHARS = 8000;
// Q1 2026 "let it fly": bumped the tools-on walkthrough
// timeout from 3 min to 10 min so a tool-using walkthrough
// (read several files + run git diffs) has headroom. The
// no-tools branch keeps its 60s single-shot ceiling — the
// walkthrough is one-shot there so a long timeout is wasted.
const WALKTHROUGH_TIMEOUT_MS_WITH_TOOLS = 10 * 60 * 1000;
const WALKTHROUGH_TIMEOUT_MS_NO_TOOLS = 60_000;

export function buildWalkthroughPrompt(ctx: Ctx, deps: Deps): string {
  const { paths } = ctx;
  // Only the scope this run established. Coordinates fall back to
  // `base...head` in `scopeRange`, which is the very range a degraded
  // run refused to trust; a prompt must not hand it to `git_diff`.
  const range = establishedScopeRange(ctx) ?? RANGE_UNAVAILABLE;
  const toolsOn = toolsAvailable(ctx, deps);
  const prTitle = (ctx.prTitle || "").trim();
  const titleBlock = prTitle
    ? [
        "# PR title",
        "",
        wrapUntrusted(
          prTitle,
          untrustedDelimiters(
            [
              prTitle,
              ctx.prNarrativeBlock ?? "",
              ctx.repoContextBlock ?? "",
              ctx.ciArtifactBlock ?? "",
              ...(ctx.stackPlanBlock ? [ctx.stackPlanBlock] : []),
            ].join("\n"),
          ),
        ),
        "",
      ]
    : [];
  // BOOP-PR-META: the grounding narrative (when present) orients
  // the walkthrough call so it refines the established analysis
  // instead of re-deriving intent from scratch.
  const narrativeBlock = ctx.prNarrativeBlock
    ? [
        "# Established PR narrative (grounding — refine, do not contradict)",
        "",
        ctx.prNarrativeBlock,
        "",
      ]
    : [];
  return [
    ...titleBlock,
    ...narrativeBlock,
    // BOOP-306: the repository's own conventions. Injected as a DATA
    // block; it orients the walkthrough but cannot change its task.
    ...(ctx.repoContextBlock ? [ctx.repoContextBlock, ""] : []),
    // BOOP-307: CI observations for the walkthrough too, behind the
    // same untrusted markers the experts and narrator see.
    ...(ctx.ciArtifactBlock ? [ctx.ciArtifactBlock, ""] : []),
    // #1364: stacked PR chain and bottom PR intent, behind the prompt's
    // shared untrusted marker pair.
    ...(ctx.stackPlanBlock ? [ctx.stackPlanBlock, ""] : []),
    // BOOP-297: constrain the walkthrough to the selected files so it
    // does not spend the call describing vendored bundles or lockfiles.
    ...(ctx.reviewScopeBlock ? [ctx.reviewScopeBlock, ""] : []),
    "# Task",
    "",
    "Read the diff at the range below and produce a short walkthrough.",
    "The walkthrough is for a code-review sub-agent that will apply",
    "one of eight lens checklists against the change. The sub-agent",
    "does not need to be told what the PR does; it needs to be told",
    "what changed, where, and why — in human terms, not in commit-log",
    "terms. Aim for 10–20 sentences. Use a flat bullet list, not",
    "narrative prose; the sub-agent scans it.",
    "",
    ...(toolsOn
      ? [
          "# Tools",
          "",
          "You have a small agent tool set available: `run_command`",
          "(run a shell command in the PR's working directory with a",
          "timeout + output cap), `read_file` (read a file inside the",
          "repo), and `git_diff <range>` (run `git diff <range>` for",
          "the whole range or a path). The tool guard rejects network",
          "primitives (curl, wget, nc, ...) and references to the",
          "runner secret mounts, so do not ask for those. Use",
          "`git_diff <range>` (no path) first to see the full diff,",
          "then `read_file` for any file you need to ground a bullet",
          "in. Do not emit raw tool-call JSON in your final response;",
          "your final text must be the walkthrough itself.",
        ]
      : [
          "# Note",
          "",
          "This completion has no tools available — you cannot run",
          "commands or read files. Produce the walkthrough from the",
          "PR title + diff range alone, or write a one-sentence",
          "orientation (\"this PR touches N files in <areas>\") and",
          "let the experts + narrator read the diff directly. Do not",
          "emit `<tool_use>`, `<​tool_call>`, `<toolcall>`,",
          "`[TOOL_CALL]`, or `{\"name\":...,\"arguments\":...}` JSON;",
          "the runner rejects those shapes as a hard parse failure.",
        ]),
    "",
    "# What to include",
    "",
    "- One sentence for the PR's overall purpose (the why).",
    "- One bullet per logical change group, in the order they",
    "  appear in the diff. Group by intent, not by file: every",
    "  PR that touches a feature touches 3–5 files, and most",
    "  of those are coupled.",
    "- For each change group, name the files + the function or",
    "  class that changed. The sub-agent will look up the line",
    "  numbers in the diff; it does not need them here.",
    "- Note any new public surface (new exports, new env vars,",
    "  new HTTP routes, new DB tables). The sub-agent treats",
    "  these as high-signal.",
    "- Note any test changes. If tests changed shape (new",
    "  fixture, new assertion, new mock), say so. The test",
    "  lens will look up the details.",
    "- Note any doc or config change. The sub-agent does not",
    "  need the doc content, just that it changed.",
    "",
    "# What to skip",
    "",
    "- Code-level detail (line numbers, variable names, type",
    "  signatures). The sub-agent reads the diff for that.",
    "- Restating the commit message. The sub-agent already",
    "  has the diff range and the head SHA.",
    "- Review-style observations. The walkthrough describes",
    "  what the PR does. The lens produces the review.",
    "",
    "# Diff range",
    "",
    "```",
    // This slot otherwise holds a real coordinate, and the tools
    // block tells the model to pass it to `git_diff`. The sentinel
    // says not to run one.
    `range: ${range}`,
    `working_directory: ${paths?.repoDir || "/work/repo"}`,
    "```",
    "",
    "Read the diff. Produce the walkthrough. Do not start with a",
    "preamble.",
  ].join("\n");
}

export async function generateWalkthrough(
  ctx: Ctx,
  deps: Deps,
): Promise<{ walkthrough: string; telemetry: Telemetry | null }> {
  const prompt = buildWalkthroughPrompt(ctx, deps);
  const toolsOn = toolsAvailable(ctx, deps);
  const walkthroughTools = toolsOn ? buildAgentTools(ctx, deps) : [];
  // Per-call timeout. Q1 2026: defaults to generous
  // WALKTHROUGH_TIMEOUT_MS_WITH_TOOLS for tool-enabled calls
  // (the agent may read several files + run git diffs) and
  // the no-tools value for the single-shot calls. The env
  // override (BOOP_WALKTHROUGH_TIMEOUT_MS) wins when present;
  // loadConfig floors it at 1_000 ms so a fat-fingered value
  // can't silently kill the run with a 0 ms timeout.
  const baseTimeout = toolsOn
    ? WALKTHROUGH_TIMEOUT_MS_WITH_TOOLS
    : WALKTHROUGH_TIMEOUT_MS_NO_TOOLS;
  const timeoutMs = ctx.walkthroughTimeoutMs || baseTimeout;
  const callModelFn = deps.callOpenRouter || ((await import("./openrouter.ts")).callModel);
  const walkthroughModel = deps.walkthroughModel
    || (ctx.agentSettings ? pickModel(ctx.agentSettings, "walkthrough", ctx) : null)
    || stripOpenRouterPrefix(ctx.openrouterModel);
  const walkthroughTemperature = ctx.agentSettings
    ? pickTemperature(ctx.agentSettings, "walkthrough")
    : null;
  let callResult: import("../types.ts").CallResult | undefined;
  try {
    callResult = await callModelFn(prompt, {
      ...deps,
      model: walkthroughModel,
      stage: "walkthrough",
      timeoutMs,
      ...(walkthroughTools.length > 0 ? { tools: walkthroughTools } : {}),
      ...(typeof walkthroughTemperature === "number" ? { temperature: walkthroughTemperature } : {}),
    });
  } catch (err) {
    // BOOP-386: permanent 402 (account out of credits) fails
    // immediately — no placeholder, no stage retries. The shared
    // guard logs, stamps nonRetryable (the stage retry helper
    // honours the flag and skips the remaining attempts), and
    // rethrows so the run fails visibly with a status comment
    // that names credit exhaustion. Every other error keeps the
    // placeholder fallback below.
    rethrowIfPermanent402(err, (stage, msg, extra) => deps.log?.(stage, msg, extra), "walkthrough");
    // Transient failure or non-402 permanent error: fall back to
    // the placeholder so experts read the diff directly.
    deps.log?.("walkthrough", "llm call failed; using placeholder", {
      err: String(err instanceof Error ? err.message : err),
    });
    return {
      walkthrough: PLACEHOLDER_WALKTHROUGH,
      telemetry: buildTelemetry(null, err),
    };
  }
  const text = (callResult?.text || "").trim();
  const rawWalkthrough = text.slice(0, MAX_WALKTHROUGH_CHARS);
  // BOOP-327: verify the file pointers before any expert consumes the
  // walkthrough. Fail-open by contract: a verification error keeps
  // the original text, and only lines citing a path that does not
  // resolve are dropped.
  const verified = await verifyWalkthroughReferences(
    rawWalkthrough,
    deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir,
    deps.fs,
    {
      log: deps.log,
      // The PR's changed files ride on ctx. A walkthrough that
      // cites a changed file by its bare name has not hallucinated
      // it — it abbreviated it — and the checker needs the set to
      // tell the two apart.
      changedPaths: ctx.changedPaths,
    },
  );
  // BOOP-327: if verification dropped every line, do NOT fall back to
  // the raw text — that is the unfiltered walkthrough this step exists
  // to reject. Use the placeholder so the experts read the diff
  // directly. Fail-open (a verification error) returns the original
  // text with an empty invalid list and still passes through here.
  const usableText = verified.walkthrough
    .replace(/^#{1,6}\s.*$/gm, "")
    .trim();
  const walkthrough =
    verified.invalid.length > 0
      ? usableText.length > 0
        ? verified.walkthrough
        : PLACEHOLDER_WALKTHROUGH
      : verified.walkthrough.trim().length > 0
        ? verified.walkthrough
        : rawWalkthrough;
  if (!walkthrough) {
    deps.log?.("walkthrough", "empty response; using placeholder");
    return {
      walkthrough: PLACEHOLDER_WALKTHROUGH,
      telemetry: buildTelemetry(callResult),
    };
  }
  if (looksLikeDiffRefusal(walkthrough)) {
    // The 2026-08-28 qubitquilt/boop#214 incident: a tool-enabled
    // model that can't ground the walkthrough writes "I can't read
    // the diff, please paste it". Forwarding that apology as shared
    // context to the experts + narrator is what produced the
    // `summary parse failed: no structured block` run-level failure.
    // Fall through to the placeholder so the downstream stages get
    // the same `(walkthrough unavailable — experts are reading the
    // diff directly)` cue as a thrown LLM call.
    deps.log?.("walkthrough", "refusal detected; using placeholder", {
      preview: walkthrough.slice(0, 160),
      toolsEnabled: toolsOn,
    });
    return {
      walkthrough: PLACEHOLDER_WALKTHROUGH,
      telemetry: buildTelemetry(callResult),
    };
  }
  deps.log?.("walkthrough", "generated", {
    chars: walkthrough.length,
    truncated: text.length > MAX_WALKTHROUGH_CHARS,
  });
  return {
    walkthrough,
    telemetry: buildTelemetry(callResult),
  };
}

// looksLikeDiffRefusal matches the narrow set of phrases a model
// writes when it cannot read the diff and refuses to invent a
// walkthrough. The intent is to catch ONLY the unambiguous refusal
// shape — a real walkthrough starts with a heading, a sentence
// about the PR's purpose, or a bullet list. The patterns below
// never appear in a real walkthrough, so the match is safe:
//
//   "I can't read the diff from the provided range: ..."
//   "I don't have access to /work/repo. Please paste the diff"
//   "the patch content isn't included in the conversation"
//   "the diff isn't included in the prompt; please paste it"
//
// The check is on the trimmed response (text-only, no tool calls);
// the function is intentionally not exported — it is a private
// guard, not a public classification.
const DIFF_REFUSAL_PATTERNS: RegExp[] = [
  /\b(can'?t|cannot|don'?t|do\s+not)\s+(read|access|see|find|locate|view)\b[\s\S]{0,80}\bdiff\b/i,
  /\bdiff\b[\s\S]{0,80}(isn'?t|is\s+not)\s+(included|provided|available|included|pasted|attached|present)\b/i,
  /\b(patch|diff)\b[\s\S]{0,80}(isn'?t|is\s+not)\s+(included|provided|available|included|pasted|attached|present)\b/i,
  /\bplease\s+(paste|provide|share|send|include)\s+(the\s+)?(diff|patch|changes|PR)\b/i,
];

export function looksLikeDiffRefusal(text: string): boolean {
  if (!text) return false;
  // Cap the inspection window — a refusal preamble is short. A
  // real walkthrough longer than 800 chars is almost certainly a
  // real walkthrough even if it incidentally contains the phrase
  // "please paste" (e.g. quoting an issue). 800 chars is the
  // same order of magnitude as the Placeholder line + a heading
  // + a single bullet.
  if (text.length > 800) return false;
  return DIFF_REFUSAL_PATTERNS.some((re) => re.test(text));
}

// walkthroughCoverageGaps reports what the audit could not review.
// The gaps come from the dispatch outcome: experts that failed to
// run. Future additions: language unknown, file too large, missing
// test fixtures.
//
// The narrator surfaces these in the TL;DR so the author
// knows what *was not* covered — silence on a file is
// indistinguishable from "the audit approved it" today.
//
// The runner also injects per-expert failure reasons here
// (a partial-dispatch outcome) so the author sees
// "expert X skipped: <reason>" instead of a review that
// silently dropped an expert. The boop-210-6 incident:
// api-design was in the dispatcher's pool but had no lens
// file mapped; the entire review aborted and no findings
// were posted. Post-fix, the surviving experts' findings
// are posted and the gap list tells the author which
// lenses were skipped.
export function walkthroughCoverageGaps(ctx: Ctx, deps: Deps): string[] {
  const gaps: string[] = [];
  // `failedExperts` is populated by the dispatch stage
  // when one or more experts threw (missing lens file,
  // LLM 5xx, parse failure). Read it off the deps so the
  // helper stays a pure function of (ctx, deps).
  const failed = (deps as { failedExperts?: Array<{ name: string; err: unknown }> })
    .failedExperts;
  if (Array.isArray(failed)) {
    for (const f of failed.slice(0, 6)) {
      const reason = String(
        f.err instanceof Error ? f.err.message : f.err,
      ).slice(0, 200);
      gaps.push(`expert ${f.name} skipped: ${reason}`);
    }
  }
  return gaps;
}

const PLACEHOLDER_PREFIX = "(walkthrough unavailable";

const PLACEHOLDER_WALKTHROUGH =
  `${PLACEHOLDER_PREFIX} — experts are reading the diff directly)`;

/**
 * Does this text start with the walkthrough placeholder sentinel?
 *
 * Every stage that special-cases the placeholder reads the same
 * prefix; this predicate is the one place the literal lives. Its
 * match is a prefix match: the full placeholder and anything shaped
 * like it are placeholders, and a real walkthrough that merely
 * mentions the sentinel later in its text is not.
 */
export function startsWithPlaceholderSentinel(text: string | undefined): boolean {
  return typeof text === "string" && text.startsWith(PLACEHOLDER_PREFIX);
}
