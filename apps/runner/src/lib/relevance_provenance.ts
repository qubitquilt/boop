// Relevance provenance (BOOP-325): the "team accepted/rejected
// before" signal. The validator reads provenance to nudge on
// previously-addressed findings; the addressed-detection loop
// (BOOP-318) writes provenance at end-of-run.

import { fetchRunJson, postWithRetry, runUrl } from "./dashboard.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

/**
 * RelevanceProvenanceRecord is one provenance entry from the receiver.
 */
export type RelevanceProvenanceRecord = {
	tenant_id: string;
	finding_key: string;
	verdict: "accepted" | "rejected" | "revised";
	finding_facts: Record<string, unknown>;
	decided_by: string;
	decided_at: string;
};

/**
 * fetchRelevanceProvenance reads the provenance for a finding key.
 * Returns null on any failure.
 */
export async function fetchRelevanceProvenance(
	ctx: Ctx,
	deps: Deps,
	findingKey: string,
): Promise<RelevanceProvenanceRecord | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	const parsed = await fetchRunJson<Record<string, unknown>>(
		ctx,
		"relevance-provenance",
		{},
		deps,
		"relevance-provenance",
		{ finding_key: findingKey },
	);
	if (!parsed || typeof parsed.finding_key !== "string") return null;
	return {
		tenant_id: parsed.tenant_id as string,
		finding_key: parsed.finding_key as string,
		verdict: parsed.verdict as "accepted" | "rejected" | "revised",
		finding_facts: (parsed.finding_facts as Record<string, unknown>) || {},
		decided_by: parsed.decided_by as string,
		decided_at: parsed.decided_at as string,
	};
}

/**
 * buildProvenanceBlock renders the provenance signal for the validator.
 * Returns "" when there is no provenance.
 */
export function buildProvenanceBlock(record: RelevanceProvenanceRecord | null): string {
	if (!record) return "";
	const facts = record.finding_facts;
	const headline = typeof facts.headline === "string" ? facts.headline : "unknown finding";
	const rationale = typeof facts.rationale === "string" ? facts.rationale : "";

	const verdictLabel = record.verdict === "accepted" ? "ACCEPTED" :
		record.verdict === "rejected" ? "REJECTED" : "REVISED";

	return [
		"## Prior team verdict on this finding",
		"",
		`A semantically identical finding was **${verdictLabel}** by @${record.decided_by} on ${record.decided_at}.`,
		"",
		`**Finding:** ${headline}`,
		rationale ? `\n**Rationale:** ${rationale}` : "",
		"",
		"This is context only — your verdict is independent. But consider",
		"whether the team's prior reasoning still applies.",
		"",
	].join("\n");
}

/**
 * postRelevanceProvenance writes the team's verdict on a finding.
 * Called by the validator for each finding it evaluates.
 * Returns true on success, false on failure. Never throws.
 */
export async function postRelevanceProvenance(
	ctx: Ctx,
	deps: Deps,
	findingKey: string,
	verdict: "accepted" | "rejected" | "revised",
	findingFacts: Record<string, unknown>,
): Promise<boolean> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return false;
	if (!findingKey) return false;

	const body = JSON.stringify({
		finding_key: findingKey,
		verdict,
		finding_facts: findingFacts,
	});

	const url = runUrl(ctx, "relevance-provenance");
	const ok = await postWithRetry(
		url,
		body,
		ctx.dashboardToken,
		deps,
		"relevance-provenance",
	);
	return ok;
}

/**
 * recordRunProvenance writes provenance for all findings in a run
 * at end-of-run. Uses the classifier's verdicts (accepted/rejected).
 * This feeds the addressed-detection learning loop (BOOP-318).
 */
export async function recordRunProvenance(
	ctx: Ctx,
	deps: Deps,
	findings: Finding[],
): Promise<void> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return;

	for (const f of findings) {
		// TypeScript Finding uses `title`, `expert`, `body`, `id`,
		// `rejected_reason`, `validatorVerdict`, `path`, `line`.
		const key = f.id || f.title || "";
		if (!key) continue;
		const verdict = f.rejected_reason
			? "rejected"
			: (f.validatorVerdict === "confirmed" ? "accepted" : "rejected");

		const facts = {
			headline: f.title || "unknown finding",
			rationale: f.body || "",
			lens: f.expert || "",
			path: f.path || "",
			line: f.line ?? 0,
		};

		await postRelevanceProvenance(ctx, deps, key, verdict, facts);
	}
}