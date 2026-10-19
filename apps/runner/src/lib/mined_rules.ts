// Mined rules (BOOP-324): the runner's rule miner stage and the
// read adapter for approved rules.
//
// The rule miner runs at end-of-run, analyzes the findings that
// were addressed (accepted fixes), and proposes candidate rules.
// Approved rules are injected as lenses in subsequent reviews.

import { fetchRunJson, postWithRetry } from "./dashboard.ts";
import type { Ctx, Deps, Finding } from "../types.ts";
import { buildMinedRulesPrompt } from "./mined_rules_prompt.ts";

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
 */
export async function fetchApprovedMinedRules(
	ctx: Ctx,
	deps: Deps,
): Promise<ApprovedMinedRule[] | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	const parsed = await fetchRunJson<{ rules?: unknown }>(
		ctx,
		"mined-rules",
		{},
		deps,
		"mined-rules",
		{ approved: "true" },
	);
	if (!parsed.rules || !Array.isArray(parsed.rules)) return null;
	const rules: ApprovedMinedRule[] = [];
	for (const r of parsed.rules) {
		if (typeof r === "object" && r !== null && "rule_body" in r) {
			const rb = r as Record<string, unknown>;
			if (typeof rb.rule_body === "string" && typeof rb.id === "number") {
				rules.push({
					id: rb.id as number,
					tenant_id: rb.tenant_id as string,
					rule_body: rb.rule_body as string,
					source_prs: Array.isArray(rb.source_prs) ? (rb.source_prs as unknown[]).map((x) => Number(x)) : [],
					confidence: typeof rb.confidence === "number" ? rb.confidence : 0,
				});
			}
		}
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
 * postMinedRuleCandidate sends a candidate rule to the receiver.
 * Returns the created rule's ID on success, null on failure.
 * Never throws.
 */
export async function postMinedRuleCandidate(
	ctx: Ctx,
	deps: Deps,
	candidate: MinedRuleCandidate,
): Promise<number | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	if (candidate.rule_body.trim() === "" || candidate.source_prs.length === 0) return null;

	const body = JSON.stringify({
		rule_body: candidate.rule_body,
		source_prs: candidate.source_prs,
		confidence: candidate.confidence,
	});

	const result = await postWithRetry(
		ctx,
		"mined-rules",
		body,
		deps,
		"mined-rules",
	);
	if (!result || typeof result.id !== "number") return null;
	return result.id;
}

/**
 * runMinedRulesMiner is the end-of-run stage that proposes rules
 * from addressed findings.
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

	const _prompt = buildMinedRulesPrompt(addressed);
	// TODO: call LLM to generate candidates
	// For now, return empty — the full implementation needs the LLM call
	return [];
}