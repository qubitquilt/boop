// BOOP-319: the obligations pass.
//
// A cross-location reliance is a triple: a place that relies on a
// property, and the place that establishes it. No single function
// verifies such a property, which is why the language-agnostic
// catalog can only reach it as prose — the `coupled-invariants` skill
// asks for it, and the model has to hold both ends in one context.
//
// The runner enumerates the triples from the diff, then checks each
// one with a small verifier that must physically read both ends. A
// violated obligation becomes a finding.
//
// The pass is bounded — a cap on the triples, on the verifiers, and
// on each call — and fail-open: any failure produces nothing and the
// review proceeds exactly as it did before.
//
// A verifier that answers without reading both ends is discarded. The
// runner cannot take "the property holds" on trust from a call that
// never looked at the code: the whole point of the pass is that the
// two ends are read together.

import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { reviewRange } from "./security.ts";
import { safeJsonParse } from "./json_shape.ts";
import { createReadCoverage, hasPathRead } from "./reading_coverage.ts";
import { stripOpenRouterPrefix } from "./openrouter.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

/** The most triples one pass will enumerate. */
export const OBLIGATIONS_MAX_TRIPLES = 5;
/** The most verifiers one pass will run. */
export const OBLIGATIONS_MAX_VERIFIERS = 5;
/** Per-call timeout. A verifier reads two files and answers. */
export const OBLIGATIONS_TIMEOUT_MS = 120_000;

/** The lens the obligation findings belong to. */
export const OBLIGATIONS_EXPERT = "coupled-invariants";

/** One cross-location reliance. */
export type Obligation = {
  /** The file where the reliance happens. */
  where: string;
  /** The file that establishes what is relied on. */
  reliesOn: string;
  /** The property that must hold between the two. */
  property: string;
};

/** What the verifier concluded. */
export type ObligationVerdict = {
  /** "violated" — the property does not hold. "holds" — it does.
   *  "unclear" — the two ends do not settle it. */
  verdict: "violated" | "holds" | "unclear";
  /** Why, in one line. */
  reason: string;
  /** True when the verifier read both ends. A verdict without that
   *  is discarded. */
  readBothEnds: boolean;
};

export function buildObligationScanPrompt(ctx: Ctx, deps: Deps): string {
  const range = ctx.diffRange || reviewRange(ctx) || `${ctx.prBaseRef}...${ctx.prHeadSha}`;
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir || "/work/repo";
  return [
    "# Task",
    "",
    "Find the cross-location reliance triples in this change.",
    "",
    "A reliance triple is three things:",
    "- where: the file where something RELIES on a property;",
    "- reliesOn: the file that establishes that property;",
    "- property: the property that must hold between the two.",
    "",
    "Only report a triple when the two ends are in DIFFERENT files and",
    "nothing in either file checks the property on its own. A property",
    "one function verifies is not a cross-location reliance.",
    "",
    "Read the diff. Report at most five triples, most load-bearing",
    "first. If the change has no cross-location reliance, report none.",
    "",
    "# Diff range",
    "",
    "```",
    `range: ${range}`,
    `working_directory: ${repoDir}`,
    "```",
    "",
    "# Output",
    "",
    "Return a single JSON object and nothing else:",
    "",
    "```json",
    "{",
    '  "obligations": [',
    "    {",
    '      "where": "path/to/one.ts",',
    '      "reliesOn": "path/to/two.ts",',
    '      "property": "the property that must hold between them"',
    "    }",
    "  ]",
    "}",
    "```",
  ].join("\n");
}

export function buildObligationVerifyPrompt(
  obligation: Obligation,
  ctx: Ctx,
  deps: Deps,
): string {
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir || "/work/repo";
  return [
    "# Task",
    "",
    "Check one cross-location reliance.",
    "",
    `- where: ${obligation.where}`,
    `- reliesOn: ${obligation.reliesOn}`,
    `- property: ${obligation.property}`,
    "",
    "Read BOTH files with `read_file`. Do not answer from the paths",
    "alone: the property is only settled by the code on both sides.",
    "",
    "Then answer whether the property holds:",
    "",
    "```json",
    "{",
    '  "verdict": "violated | holds | unclear",',
    '  "reason": "one line: what in the code settles it"',
    "}",
    "```",
    "",
    "# Working directory",
    "",
    "```",
    `working_directory: ${repoDir}`,
    "```",
  ].join("\n");
}

/** parseObligations reads the scan's JSON. Anything unusable is
 *  dropped: the pass is an enhancement, never a gate. */
export function parseObligations(text: string | null | undefined): Obligation[] {
  const parsed = safeJsonParse<{ obligations?: unknown } | null>(text, null);
  if (!parsed || typeof parsed !== "object") return [];
  const raw = Array.isArray(parsed.obligations) ? parsed.obligations : [];
  const out: Obligation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const where = typeof o.where === "string" ? o.where.trim() : "";
    const reliesOn = typeof o.reliesOn === "string" ? o.reliesOn.trim() : "";
    const property = typeof o.property === "string" ? o.property.trim() : "";
    if (!where || !reliesOn || !property) continue;
    // The two ends must be different files: a single file cannot
    // hold a cross-location reliance.
    if (where === reliesOn) continue;
    out.push({ where, reliesOn, property });
    if (out.length >= OBLIGATIONS_MAX_TRIPLES) break;
  }
  return out;
}

/** parseVerdict reads the verifier's JSON. */
export function parseVerdict(text: string | null | undefined): {
  verdict: ObligationVerdict["verdict"];
  reason: string;
} | null {
  const parsed = safeJsonParse<Record<string, unknown> | null>(text, null);
  if (!parsed || typeof parsed !== "object") return null;
  const v = parsed.verdict;
  if (v !== "violated" && v !== "holds" && v !== "unclear") return null;
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
  if (!reason) return null;
  return { verdict: v, reason };
}

/**
 * enumerateObligations asks the model for the change's reliance
 * triples. Never throws: a failed call yields no triples.
 */
export async function enumerateObligations(
  ctx: Ctx,
  deps: Deps,
): Promise<Obligation[]> {
  const callOpenRouterFn = deps.callOpenRouter || (await import("./openrouter.ts")).callOpenRouter;
  const tools = toolsAvailable(ctx, deps) ? buildAgentTools(ctx, deps) : [];
  const model = stripOpenRouterPrefix(ctx.openrouterModel);
  const result = await callOpenRouterFn(buildObligationScanPrompt(ctx, deps), {
    ...deps,
    model,
    stage: "obligations:scan",
    timeoutMs: OBLIGATIONS_TIMEOUT_MS,
    ...(tools.length > 0 ? { tools } : {}),
  });
  return parseObligations(result?.text);
}

/**
 * verifyObligation checks one triple.
 *
 * The verifier gets its own read tracker, so the runner can tell
 * which files THIS call touched. A verdict from a call that did not
 * read both ends is discarded: the property is settled by the code on
 * both sides, and an answer that never looked at it is not evidence.
 */
export async function verifyObligation(
  obligation: Obligation,
  ctx: Ctx,
  deps: Deps,
): Promise<ObligationVerdict> {
  const callOpenRouterFn = deps.callOpenRouter || (await import("./openrouter.ts")).callOpenRouter;
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
  const coverage = createReadCoverage();
  const verifierDeps = { ...deps, readCoverage: coverage } as Deps;
  const tools = toolsAvailable(ctx, deps) ? buildAgentTools(ctx, verifierDeps) : [];
  const model = stripOpenRouterPrefix(ctx.openrouterModel);
  const result = await callOpenRouterFn(
    buildObligationVerifyPrompt(obligation, ctx, deps),
    {
      // The verifier's own deps, so the call carries the same read
      // tracker the tools write to.
      ...verifierDeps,
      model,
      stage: "obligations:verify",
      timeoutMs: OBLIGATIONS_TIMEOUT_MS,
      ...(tools.length > 0 ? { tools } : {}),
    },
  );
  const parsed = parseVerdict(result?.text);
  if (!parsed) {
    return { verdict: "unclear", reason: "the verifier's answer was unusable", readBothEnds: false };
  }
  const readBothEnds =
    hasPathRead(coverage, obligation.where, repoDir) &&
    hasPathRead(coverage, obligation.reliesOn, repoDir);
  return { ...parsed, readBothEnds };
}

/**
 * runObligationsPass enumerates the triples, verifies each one, and
 * returns the findings.
 *
 * Fail-open: a failure anywhere yields fewer findings, never an
 * exception. The caller is a sub-stage, and a sub-stage that throws
 * fails the review.
 */
export async function runObligationsPass(
  ctx: Ctx,
  deps: Deps,
): Promise<Finding[]> {
  const obligations = await enumerateObligations(ctx, deps);
  if (obligations.length === 0) return [];
  const findings: Finding[] = [];
  const batch = obligations.slice(0, OBLIGATIONS_MAX_VERIFIERS);
  for (let i = 0; i < batch.length; i++) {
    const obligation = batch[i]!;
    let verdict: ObligationVerdict;
    try {
      verdict = await verifyObligation(obligation, ctx, deps);
    } catch {
      // A verifier that threw tells us nothing. The pass is
      // fail-open: skip this triple and keep the rest.
      continue;
    }
    if (verdict.verdict !== "violated") continue;
    if (!verdict.readBothEnds) {
      deps.log?.("obligations", "verdict discarded: the verifier did not read both ends", {
        where: obligation.where,
        reliesOn: obligation.reliesOn,
      });
      continue;
    }
    findings.push({
      id: `OBL-${i + 1}`,
      expert: OBLIGATIONS_EXPERT,
      // Follow-up, not Blocking: the pass is a mechanical cross-file
      // check with a model verifier, and a false positive that blocks
      // a merge costs more than one that asks for attention. The
      // validator can still revise it up.
      severity: "follow-up",
      title: `The property does not hold: ${obligation.property}`,
      body:
        `${obligation.where} relies on ${obligation.reliesOn}. ` +
        `The property that must hold between them: ${obligation.property}. ` +
        `A verifier that read both files found it violated. ${verdict.reason}`,
      path: obligation.where,
    });
  }
  return findings;
}
