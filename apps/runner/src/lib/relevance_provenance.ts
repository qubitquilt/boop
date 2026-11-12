// Relevance provenance (BOOP-325): the "team accepted/rejected
// before" signal. The validator reads provenance to nudge on
// previously-addressed findings; the addressed-detection loop
// (BOOP-318) writes provenance at end-of-run.

import { createHash } from "node:crypto";
import { fetchRunJson, postRunJson } from "./dashboard.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

/**
 * The provenance verdict vocabulary, closed. The receiver's CHECK
 * constraint enforces the same three values at the database, and
 * the reader rejects anything outside them rather than casting it
 * through — an unrecognised verdict is not a verdict.
 */
export const PROVENANCE_VERDICTS = ["accepted", "rejected", "revised"] as const;
export type ProvenanceVerdict = (typeof PROVENANCE_VERDICTS)[number];

/**
 * RelevanceProvenanceRecord is one provenance entry from the receiver.
 */
export type RelevanceProvenanceRecord = {
	tenant_id: string;
	finding_key: string;
	verdict: ProvenanceVerdict;
	/** The facts the team saw at decision time. An OBJECT on the
	 *  wire — the receiver stores it in a JSONB column. */
	finding_facts: Record<string, unknown>;
	decided_by: string;
	decided_at: string;
};

/**
 * VERDICT_LABELS renders each verdict for the prompt.
 *
 * Typed over the closed vocabulary, so a missing label is a
 * COMPILE error rather than a runtime "not recorded" fallback: the
 * reader already rejects a verdict outside the vocabulary, so
 * every record that exists has a label.
 */
export const VERDICT_LABELS: Record<ProvenanceVerdict, string> = {
	accepted: "ACCEPTED",
	rejected: "REJECTED",
	revised: "REVISED",
};

/**
 * isProvenanceVerdict narrows an unknown value to the closed
 * vocabulary. The comparison is against the exported list, so the
 * vocabulary has one spelling — the list, the type, and this
 * guard cannot drift apart.
 */
export function isProvenanceVerdict(value: unknown): value is ProvenanceVerdict {
	return (
		typeof value === "string" &&
		(PROVENANCE_VERDICTS as readonly string[]).includes(value)
	);
}

/**
 * provenanceKey is the semantic identity a provenance row is keyed
 * on: lens | path | normalized title.
 *
 * NOT the runner's per-run finding id. That id is a positional
 * label ("B-1", "F-1") minted fresh each run, so keying the table
 * on it means run two overwrites run one's row whether or not the
 * two findings are related. The key here is stable across runs for
 * the same underlying issue, which is what makes "the team already
 * rejected this" a question that can be asked.
 *
 * The normalization mirrors the receiver's
 * store.NormalizeFindingSnippet: whitespace-collapsed, marker-
 * stripped, case-folded. A title that differs only in whitespace or
 * case is the same title.
 */
/**
 * normalizeProvenanceTitle is the title half of the provenance key's
 * normalization: trimmed, case-folded, whitespace-collapsed. A title
 * that differs only in whitespace or case is the same title.
 *
 * Exported so the trap dedupe (BOOP-380) reuses the one spelling
 * instead of writing a second normalizer beside it.
 */
export function normalizeProvenanceTitle(title: string): string {
	return (title || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * normalizeProvenancePath is the path half: trimmed, a leading "./"
 * stripped, case-folded. Same reuse contract as the title normalizer.
 */
export function normalizeProvenancePath(path: string): string {
	return (path || "").trim().replace(/^\.\//, "").toLowerCase();
}

export function provenanceKey(finding: {
	expert?: string;
	path?: string;
	title?: string;
}): string {
	const lens = (finding.expert || "").trim().toLowerCase();
	const path = normalizeProvenancePath(finding.path || "");
	const title = normalizeProvenanceTitle(finding.title || "");
	if (!path || !title) return "";
	const h = createHash("sha256");
	h.update(lens);
	h.update("\x1f");
	h.update(path);
	h.update("\x1f");
	h.update(title);
	return "k3:" + h.digest("hex").slice(0, 32);
}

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
	// The verdict is a closed vocabulary, and an unknown one is not
	// a verdict at all. Casting it unchecked would let a fourth
	// value through and render it as REVISED, which is a decision
	// the team never made. An unrecognised verdict yields no
	// record.
	const verdict = parsed.verdict;
	if (!isProvenanceVerdict(verdict)) {
		return null;
	}
	// finding_facts is a JSON OBJECT on the wire. A string here
	// means the shape drifted; parse it rather than treating a
	// string as a record, which would render every field undefined.
	let facts: Record<string, unknown> = {};
	const raw = parsed.finding_facts;
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		facts = raw as Record<string, unknown>;
	} else if (typeof raw === "string") {
		try {
			const decoded: unknown = JSON.parse(raw);
			if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
				facts = decoded as Record<string, unknown>;
			}
		} catch {
			facts = {};
		}
	}
	return {
		tenant_id: typeof parsed.tenant_id === "string" ? parsed.tenant_id : "",
		finding_key: parsed.finding_key,
		verdict,
		finding_facts: facts,
		decided_by: typeof parsed.decided_by === "string" ? parsed.decided_by : "",
		decided_at: typeof parsed.decided_at === "string" ? parsed.decided_at : "",
	};
}

/**
 * renderPriorVerdict renders the team's prior decision as the
 * prose the validator reads alongside a finding.
 *
 * This is the ONE owner of the record-to-prose job. The validator
 * (lib/validate.ts) calls it — there is no second copy of this
 * wording, and no renderer without a caller.
 *
 * The wording keeps it context rather than instruction: the team
 * said no, and that is worth knowing, but the validator's job is
 * to judge the code as it is now — the code may have changed since,
 * and the team may have been wrong.
 */
export function renderPriorVerdict(record: RelevanceProvenanceRecord): string {
	const facts = record.finding_facts || {};
	const headline = typeof facts.headline === "string" ? facts.headline : "";
	const rationale = typeof facts.rationale === "string" ? facts.rationale : "";
	// The verdict is a closed vocabulary, so the label is a lookup
	// over that vocabulary rather than a chain of conditionals. A
	// value outside the vocabulary has no label — and cannot reach
	// this function, because the reader rejects it.
	const label = VERDICT_LABELS[record.verdict];
	const parts = [
		`The team ${label} a semantically identical finding (${record.decided_by}, ${record.decided_at}).`,
	];
	if (headline) parts.push(`Their finding: ${headline}`);
	if (rationale) parts.push(`Their reasoning: ${rationale}`);
	parts.push(
		"This is context, not a verdict you must copy. The code may have changed since, and the team may have been wrong.",
	);
	return parts.join(" ");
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
	verdict: ProvenanceVerdict,
	findingFacts: Record<string, unknown>,
): Promise<boolean> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return false;
	if (!findingKey) return false;

	const result = await postRunJson(
		ctx,
		"relevance-provenance",
		{
			finding_key: findingKey,
			verdict,
			finding_facts: findingFacts,
		},
		deps,
		"relevance-provenance",
	);
	return result !== null;
}

/**
 * verdictForFinding maps a finding's validator verdict onto the
 * provenance vocabulary.
 *
 * The four cases are distinct and collapsing them writes a decision
 * nobody made:
 *
 *   confirmed -> accepted  (the validator upheld the finding)
 *   revised   -> revised   (the validator upheld it at a new severity)
 *   rejected  -> rejected  (the validator dropped it)
 *   absent    -> null      (the validator never judged it; the
 *                           fail-forward default is not a verdict)
 *
 * A finding the validator never saw carries no validatorVerdict at
 * all. Recording that as "rejected" would put a rejection into the
 * table that the next review reads as the team's prior verdict.
 */
export function verdictForFinding(finding: Finding): ProvenanceVerdict | null {
	switch (finding.validatorVerdict) {
		case "confirmed":
			return "accepted";
		case "revised":
			return "revised";
		case "rejected":
			return "rejected";
		case "unavailable":
			return null;
		default:
			return null;
	}
}

/**
 * recordRunProvenance writes provenance for all findings in a run
 * at end-of-run. Uses the validator's verdicts.
 * This feeds the addressed-detection learning loop (BOOP-318).
 *
 * Returns the counts the caller logs: how many records were
 * written, how many were skipped (no semantic key, or no verdict),
 * and how many writes failed. A count of "findings seen" would
 * read as "records written" in the job log even when every write
 * failed, which is exactly the dishonest log line this returns
 * counts to prevent.
 */
export async function recordRunProvenance(
	ctx: Ctx,
	deps: Deps,
	findings: Finding[],
): Promise<{ written: number; skipped: number; failed: number }> {
	const counts = { written: 0, skipped: 0, failed: 0 };
	if (!ctx.dashboardUrl || !ctx.dashboardToken) {
		return { written: 0, skipped: 0, failed: 0 };
	}

	for (const f of findings) {
		const key = provenanceKey(f);
		if (!key) {
			counts.skipped++;
			continue;
		}
		const verdict = verdictForFinding(f);
		if (!verdict) {
			counts.skipped++;
			continue;
		}

		const facts = {
			headline: f.title || "",
			rationale: f.body || "",
			lens: f.expert || "",
			path: f.path || "",
			line: f.line ?? 0,
		};

		const ok = await postRelevanceProvenance(ctx, deps, key, verdict, facts);
		if (ok) counts.written++;
		else counts.failed++;
	}
	return counts;
}
