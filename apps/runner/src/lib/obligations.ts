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
// on the whole pass — and fail-open: any failure produces nothing and
// the review proceeds exactly as it did before.
//
// A verifier that answers without reading both ends is discarded. The
// runner cannot take "the property holds" on trust from a call that
// never looked at the code: the whole point of the pass is that the
// two ends are read together. The trust rule is in the verdict's
// TYPE, so a caller cannot consume a verdict without it.

import { buildAgentTools, toolsAvailable } from "./tools.ts";
import { RANGE_UNAVAILABLE, establishedScopeRange } from "./diff_scope.ts";
import { safeJsonParse } from "./json_shape.ts";
import { createReadCoverage, hasOpenedPath } from "./reading_coverage.ts";
import { stripOpenRouterPrefix } from "./openrouter.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

/** The most triples one pass will verify. */
export const OBLIGATIONS_MAX_VERIFIERS = 5;
/**
 * The most triples the parser accepts.
 *
 * A backstop against a runaway response, NOT the pass's budget: the
 * pass verifies OBLIGATIONS_MAX_VERIFIERS of them, so the slice is
 * the budget and a scan that reports more is truncated there.
 */
const OBLIGATIONS_MAX_PARSED_TRIPLES = 50;
/** Per-call timeout. A verifier reads two files and answers. */
export const OBLIGATIONS_TIMEOUT_MS = 120_000;

/**
 * The expert id the obligation findings carry.
 *
 * Deliberately not a lens id: the dashboard computes emitted and kept
 * per lens, so a mechanical pass borrowing a lens's id folds its
 * numbers into that lens's, and a same-spot finding from the real
 * lens competes with the verifier's in the dedupe. The pass carries
 * its own id so the accounting stays honest.
 */
export const OBLIGATIONS_EXPERT = "obligations";

/** One cross-location reliance. */
export type Obligation = {
  /** The file where the reliance happens. */
  where: string;
  /** The file that establishes what is relied on. */
  reliesOn: string;
  /** The property that must hold between the two. */
  property: string;
};

/**
 * What the verifier concluded.
 *
 * The two arms are the trust rule: a caller narrows on `trusted`
 * before it can read a verdict, so a "violated" that nobody read
 * cannot be posted.
 */
export type ObligationVerdict =
  | {
      /** The verdict is evidence: both ends were read. */
      trusted: true;
      verdict: "violated";
      reason: string;
      /**
       * The line in the `where` file where the reliance happens.
       *
       * Required on a violation. The finding is anchored like every
       * other finding, and the kill filter drops a finding with no
       * path:line — so a violation without a line never reaches the
       * author, and the type says so instead of the rule living
       * only in a runtime branch.
       */
      line: number;
    }
  | {
      /** The verdict is evidence: both ends were read. */
      trusted: true;
      verdict: "holds" | "unclear";
      reason: string;
      /** The line, when the answer named one. */
      line?: number;
    }
  | {
      /** No trusted verdict: the ends were not read, or the answer was unusable. */
      trusted: false;
      reason: string;
    };

export function buildObligationScanPrompt(ctx: Ctx, deps: Deps): string {
  const range = establishedScopeRange(ctx) ?? RANGE_UNAVAILABLE;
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
    "`where` must be a file this change touches — a finding that points",
    "at code the PR did not change is not a finding.",
    "",
    "Read the diff. Report at most " +
      `${OBLIGATIONS_MAX_VERIFIERS} triples, most load-bearing ` +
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
    "Then answer whether the property holds, and name the line in the",
    "`where` file where the reliance happens.",
    "",
    "```json",
    "{",
    '  "verdict": "violated | holds | unclear",',
    '  "reason": "one line: what in the code settles it",',
    '  "line": 42',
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
    if (out.length >= OBLIGATIONS_MAX_PARSED_TRIPLES) break;
  }
  return out;
}

/** parseVerdict reads the verifier's JSON. */
export function parseVerdict(text: string | null | undefined):
  | { verdict: "violated"; reason: string; line: number }
  | { verdict: "holds" | "unclear"; reason: string; line?: number }
  | null {
  const parsed = safeJsonParse<Record<string, unknown> | null>(text, null);
  if (!parsed || typeof parsed !== "object") return null;
  const v = parsed.verdict;
  if (v !== "violated" && v !== "holds" && v !== "unclear") return null;
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
  if (!reason) return null;
  const line =
    typeof parsed.line === "number" && Number.isInteger(parsed.line) && parsed.line > 0
      ? parsed.line
      : undefined;
  // A violation without an anchor cannot be posted: the kill filter
  // drops a finding with no path:line. An answer that names no line
  // is therefore not a usable violation, and saying so here beats
  // producing a finding that is silently lost downstream.
  if (v === "violated") {
    if (line === undefined) return null;
    return { verdict: "violated", reason, line };
  }
  return { verdict: v, reason, ...(line ? { line } : {}) };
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
  let result: { text?: string } | undefined;
  try {
    result = await callOpenRouterFn(buildObligationScanPrompt(ctx, deps), {
      ...deps,
      model,
      stage: "obligations:scan",
      timeoutMs: OBLIGATIONS_TIMEOUT_MS,
      ...(tools.length > 0 ? { tools } : {}),
    });
  } catch (err) {
    // The SDK throws on a missing key, a failed status, and a
    // timeout. This function promises never to throw, so the failure
    // is swallowed here rather than at the one caller that catches it.
    deps.errlog?.("obligations", "the scan call failed; no triples", {
      err: String(err instanceof Error ? err.message : err),
    });
    return [];
  }
  return parseObligations(result?.text);
}

/**
 * verifyObligation checks one triple.
 *
 * The verifier gets its own read tracker, so the runner can tell
 * which files THIS call opened. A verdict from a call that did not
 * open both ends is not trusted: the property is settled by the code
 * on both sides, and an answer that never looked at it is not
 * evidence.
 *
 * A whole-range diff does not count. It covers the review's range,
 * and a path the scan invented may be outside it entirely.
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
  let result: { text?: string } | undefined;
  try {
    result = await callOpenRouterFn(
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
  } catch (err) {
    // Same contract as the scan: this function never throws.
    deps.errlog?.("obligations", "the verifier call failed", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { trusted: false, reason: "the verifier could not be run" };
  }
  const parsed = parseVerdict(result?.text);
  if (!parsed) {
    return { trusted: false, reason: "the verifier's answer was unusable" };
  }
  const readBothEnds =
    hasOpenedPath(coverage, obligation.where, repoDir) &&
    hasOpenedPath(coverage, obligation.reliesOn, repoDir);
  if (!readBothEnds) {
    return {
      trusted: false,
      reason: "the verifier did not open both ends of the reliance",
    };
  }
  return { trusted: true, ...parsed };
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
  // Without tools the verifier cannot read a file, so no verdict can
  // be trusted — and the pass would spend the scan call plus five
  // verifier calls to learn that. Check once, before the scan.
  if (!toolsAvailable(ctx, deps)) {
    deps.log?.("obligations", "no tools available; the pass cannot check a reliance");
    return [];
  }
  const obligations = await enumerateObligations(ctx, deps);
  if (obligations.length === 0) return [];
  const batch = obligations.slice(0, OBLIGATIONS_MAX_VERIFIERS);
  // The verifiers are independent, so they run together: awaited one
  // at a time, five of them against a 120 s ceiling would add ten
  // minutes of runner wall clock to a review.
  const settled = await Promise.allSettled(
    batch.map((obligation) => verifyObligation(obligation, ctx, deps)),
  );
  const findings: Finding[] = [];
  for (let i = 0; i < batch.length; i++) {
    const outcome = settled[i];
    if (!outcome || outcome.status === "rejected") {
      // A verifier that threw tells us nothing. The pass is
      // fail-open: skip this triple and keep the rest.
      continue;
    }
    const verdict = outcome.value;
    if (!verdict.trusted) {
      deps.log?.("obligations", "verdict discarded: the verifier did not read both ends", {
        where: batch[i]!.where,
        reliesOn: batch[i]!.reliesOn,
        reason: verdict.reason,
      });
      continue;
    }
    if (verdict.verdict !== "violated") continue;
    // The finding is anchored like every other finding: the kill
    // filter drops a finding with no path:line, and a violation
    // with no line never reaches the author.
    if (!verdict.line) {
      deps.log?.("obligations", "violation discarded: the verifier named no line", {
        where: batch[i]!.where,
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
      title: `The property does not hold: ${batch[i]!.property}`,
      body:
        `${batch[i]!.where} relies on ${batch[i]!.reliesOn}. ` +
        `The property that must hold between them: ${batch[i]!.property}. ` +
        `A verifier that read both files found it violated. ${verdict.reason}`,
      path: batch[i]!.where,
      line: verdict.line,
    });
  }
  return findings;
}
