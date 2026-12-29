// Mined rules (BOOP-324): the runner's rule miner stage and the
// read adapter for approved rules.
//
// The rule miner runs at end-of-run, analyzes the findings that
// were addressed (accepted fixes), and proposes candidate rules.
// Approved rules are injected as lenses in subsequent reviews.
//
// BOOP-484: a well-formed candidate used to leave for the receiver
// unquestioned, so a weak mine's five fluent rules all became lenses.
// What leaves the miner now runs through a `noul` gate that ships
// dark — see `shouldPromoteMinedRules`. Only the promotion path is
// gated; the miner itself is untouched.

import { fetchRunJson, postRunJson } from "./dashboard.ts";
import { jsonFenceBody } from "./json_shape.ts";
import { callModel } from "./llm/call.ts";
import type { Ctx, Deps, Finding } from "../types.ts";
import { buildMinedRulesPrompt } from "./mined_rules_prompt.ts";
import { shouldPromoteMinedRules } from "./decisions/new.ts";

/**
 * MINED_RULES_MAX_LINES caps the rule body the miner emits.
 * A rule is a single lens-style markdown block.
 */
export const MINED_RULES_MAX_LINES = 300;

/**
 * MINED_RULES_MAX_CANDIDATES caps how many candidate rules one
 * run can propose.
 */
export const MINED_RULES_MAX_CANDIDATES = 5;

/**
 * MINED_RULES_MAX_STEPS bounds the agent loop the miner runs in.
 * The miner makes one JSON answer; a step budget of 1 is enough and
 * a runaway loop is a cost bug.
 */
export const MINED_RULES_MAX_STEPS = 1;

/**
 * MINED_RULES_TIMEOUT_MS bounds the miner's model call. It is one
 * request over a bounded prompt, so the ceiling is generous but
 * finite: a hung call must not hold the Job open.
 */
export const MINED_RULES_TIMEOUT_MS = 120_000;

/**
 * HELD_RULE_LOG_MAX_CHARS truncates each held rule body in the
 * miner's hold log. The log carries the evidence a hold decision
 * was made on, not the full text: the candidate cap bounds how
 * many entries a hold can have, this bounds each one.
 */
const HELD_RULE_LOG_MAX_CHARS = 200;

/**
 * MinedRuleCandidate is a rule proposed by the miner.
 */
export type MinedRuleCandidate = {
	rule_body: string;
	source_prs: number[];
	confidence: number;
};

/**
 * ApprovedMinedRule is a rule that has been approved.
 */
export type ApprovedMinedRule = {
	id: number;
	tenant_id: string;
	rule_body: string;
	source_prs: number[];
	confidence: number;
};

/**
 * fetchApprovedMinedRules reads the tenant's approved rules from
 * the receiver. Returns null on any failure (no dashboard creds,
 * 404, network error) so the feature never fails a review.
 *
 * The receiver answers with a BARE ARRAY (a top-level JSON list),
 * not an object envelope. The reader checks for that shape
 * explicitly: an envelope mismatch here is invisible — the parse
 * succeeds, the array check fails, and the feature reads as "no
 * rules" while the receiver holds rows.
 */
export async function fetchApprovedMinedRules(
	ctx: Ctx,
	deps: Deps,
): Promise<ApprovedMinedRule[] | null> {
	if (ctx.preloadedMinedRules !== undefined) return ctx.preloadedMinedRules;
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	const parsed = await fetchRunJson<unknown>(
		ctx,
		"mined-rules",
		null,
		deps,
		"mined-rules",
		{ approved: "true" },
	);
	if (!Array.isArray(parsed)) return null;
	const rules: ApprovedMinedRule[] = [];
	for (const r of parsed) {
		if (typeof r !== "object" || r === null) continue;
		const rb = r as Record<string, unknown>;
		if (typeof rb.rule_body !== "string" || typeof rb.id !== "number") continue;
		rules.push({
			id: rb.id,
			tenant_id: typeof rb.tenant_id === "string" ? rb.tenant_id : "",
			rule_body: rb.rule_body,
			source_prs: Array.isArray(rb.source_prs)
				? (rb.source_prs as unknown[]).map((x) => Number(x)).filter((n) => Number.isFinite(n))
				: [],
			confidence: typeof rb.confidence === "number" ? rb.confidence : 0,
		});
	}
	return rules;
}

/**
 * buildMinedRulesBlock renders the prompt block for approved rules.
 * Returns "" when there are no approved rules.
 */
export function buildMinedRulesBlock(rules: ApprovedMinedRule[]): string {
	if (rules.length === 0) return "";
	const blocks = rules.map((r) => r.rule_body.trim()).join("\n\n---\n\n");
	return [
		"## Approved repository rules (mined from prior fixes)",
		"",
		"These rules were extracted from fixes the team accepted in prior",
		"reviews. Apply them as you would any other lens.",
		"",
		blocks,
		"",
	].join("\n");
}

/**
 * MinedRuleWrite is the outcome of one candidate write.
 *
 * A discriminated union on `outcome`, because the three states are
 * genuinely different and a boolean pair cannot hold them:
 *
 *   written              the receiver accepted the write AND the
 *                        answer carried the new rule's id
 *   written-unidentified the receiver accepted the write, but the
 *                        answer was unreadable — the rule EXISTS
 *                        and the runner cannot name it
 *   not-attempted        no request was sent (no receiver
 *                        credentials, or the candidate was
 *                        rejected locally)
 *   failed               a request was sent and did not land
 *
 * The distinction that matters: "written-unidentified" is a
 * SUCCESS with a missing detail, and "failed" is a receiver
 * fault. An operator reading a count of "failed" as "the rule was
 * lost" would be wrong about the first one — and the next run
 * would mine and write the same rule again.
 *
 * The union also stops a caller reading `id` without narrowing:
 * only the "written" arm carries one.
 */
export type MinedRuleWrite =
	| { outcome: "written"; id: number }
	| { outcome: "written-unidentified" }
	| { outcome: "not-attempted" }
	| { outcome: "failed" };

/**
 * postMinedRuleCandidate sends a candidate rule to the receiver.
 * Never throws.
 *
 * The candidate's own shape is NOT checked here. The parser
 * (`parseMinedRuleCandidates`) is the one place that decides
 * whether a candidate is well-formed — a rule with no body or no
 * source PRs never becomes a candidate at all. Re-checking it
 * here would give the same malformed candidate a second, silent
 * rejection path that looks like a receiver fault.
 */
export async function postMinedRuleCandidate(
	ctx: Ctx,
	deps: Deps,
	candidate: MinedRuleCandidate,
): Promise<MinedRuleWrite> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return { outcome: "not-attempted" };

	const result = await postRunJson(
		ctx,
		"mined-rules",
		{
			rule_body: candidate.rule_body,
			source_prs: candidate.source_prs,
			confidence: candidate.confidence,
		},
		deps,
		"mined-rules",
	);
	// A null result is a write that did not land. A non-null one
	// landed — the helper resolves an unreadable 2xx body to an
	// empty object rather than a null, precisely so the two are
	// distinguishable here.
	if (!result) return { outcome: "failed" };
	const id = typeof result.id === "number" ? result.id : null;
	return id === null
		? { outcome: "written-unidentified" }
		: { outcome: "written", id };
}

/**
 * parseMinedRuleCandidates decodes the miner's JSON answer.
 *
 * The answer is a model output, so it is parsed defensively: a
 * malformed document, a missing key, a candidate without a rule
 * body, and a confidence outside 0..1 all yield no candidate rather
 * than a broken one. A rule with no body would render as an empty
 * lens in every later review, and a confidence of 7 would sort
 * above every real rule.
 */
export function parseMinedRuleCandidates(answer: string): MinedRuleCandidate[] {
	const trimmed = (answer || "").trim();
	if (!trimmed) return [];
	// The model may wrap the JSON in a fenced block.
	const body = jsonFenceBody(trimmed, true) ?? trimmed;
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return [];
	}
	if (parsed === null || typeof parsed !== "object") return [];
	const obj = parsed as Record<string, unknown>;
	const list = Array.isArray(obj.candidates) ? obj.candidates : [];
	const out: MinedRuleCandidate[] = [];
	for (const entry of list) {
		if (typeof entry !== "object" || entry === null) continue;
		const c = entry as Record<string, unknown>;
		const ruleBody = typeof c.rule_body === "string" ? c.rule_body.trim() : "";
		if (!ruleBody) continue;
		const lines = ruleBody.split("\n");
		if (lines.length > MINED_RULES_MAX_LINES) continue;
		const sourcePRs = Array.isArray(c.source_prs)
			? (c.source_prs as unknown[])
				.map((x) => Number(x))
				.filter((n) => Number.isFinite(n) && n > 0)
			: [];
		if (sourcePRs.length === 0) continue;
		const confidence = typeof c.confidence === "number" ? c.confidence : 0;
		if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) continue;
		out.push({ rule_body: ruleBody, source_prs: sourcePRs, confidence });
	}
	return out.slice(0, MINED_RULES_MAX_CANDIDATES);
}

/**
 * runMinedRulesMiner is the end-of-run stage that proposes rules
 * from addressed findings.
 *
 * Fail-open: a failed model call, an unparseable answer, and a
 * missing model all yield no candidates. A knowledge feature that
 * can fail a review is not a knowledge feature.
 */
export async function runMinedRulesMiner(
	ctx: Ctx,
	deps: Deps,
	findings: Finding[],
): Promise<MinedRuleCandidate[]> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return [];

	// Filter to addressed findings with fixes.
	// A finding is "addressed" if it was posted (no rejected_reason)
	// and the validator confirmed it.
	const addressed = findings.filter(
		(f) => !f.rejected_reason && f.validatorVerdict === "confirmed",
	);
	if (addressed.length === 0) return [];

	const model = ctx.openrouterModel;
	if (!model) {
	 deps.errlog?.("mined-rules", "OPENROUTER_MODEL is unset; skipping the miner", {});
		return [];
	}

	// `deps.callOpenRouter` is a TEST SEAM — production never
	// assigns it. Resolving it the way every other LLM stage does
	// is what keeps this turn reachable at all.
	const callModelFn = deps.callOpenRouter || callModel;
	let raw: string;
	try {
		const result = await callModelFn(buildMinedRulesPrompt(addressed), {
			...deps,
			model,
			stage: "mined-rules",
			stepCap: MINED_RULES_MAX_STEPS,
			timeoutMs: MINED_RULES_TIMEOUT_MS,
			reasoning: { effort: "low", exclude: true },
		});
		raw = String(result.text ?? "");
	} catch (err) {
		(deps.errlog || deps.log)("mined-rules", "the miner call failed; no candidates", {
			err: String(err instanceof Error ? err.message : err),
		});
		return [];
	}

	const candidates = parseMinedRuleCandidates(raw);
	deps.log?.("mined-rules", "the miner answered", {
		candidates: candidates.length,
	});
	const gate = await shouldPromoteMinedRules(candidates, ctx, deps);
	if (gate.held.length > 0) {
		deps.log?.("mined-rules", "the promotion gate held candidates back", {
			held: gate.held.length,
			promoted: gate.promoted.length,
			// The held rule text rides the run log so a hold is
			// reviewable evidence rather than a count: the gate
			// keeps a weak rule off the panel, and an operator who
			// disagrees should be able to see what was held back
			// without re-running the miner. Truncated per body —
			// the log is not the store.
			rule_bodies: gate.held.map((c) =>
				c.rule_body.slice(0, HELD_RULE_LOG_MAX_CHARS),
			),
		});
	}
	return gate.promoted;
}
