// Risk areas (BOOP-326): locations in the codebase where merged
// bugs were patched. The runner reads risk areas when a new
// change touches a known bug location and can dispatch a "risk
// area" lens for focused review.

import { fetchRunJson, postWithRetry } from "./dashboard.ts";
import type { Ctx, Deps } from "../types.ts";

/**
 * RiskAreaRecord is one risk area from the receiver.
 */
export type RiskAreaRecord = {
	tenant_id: string;
	owner: string;
	repo: string;
	path: string;
	line_start: number;
	line_end: number;
	fixing_pr: string;
	bug_kind: "memory-safety" | "concurrency" | "linkage" | "logic" | "security" | "performance" | "other";
	severity_at_fix: "blocking" | "follow-up" | "optional" | "info";
	created_at: string;
};

/**
 * fetchRiskAreasForRepo reads all risk areas for a repository.
 * Returns null on any failure.
 */
export async function fetchRiskAreasForRepo(
	ctx: Ctx,
	deps: Deps,
): Promise<RiskAreaRecord[] | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	if (!ctx.repoOwner || !ctx.repoName) return null;

	const parsed = await fetchRunJson<{ areas?: unknown }>(
		ctx,
		"risk-areas/repo",
		{},
		deps,
		"risk-areas",
		{ owner: ctx.repoOwner, repo: ctx.repoName },
	);
	if (!parsed.areas || !Array.isArray(parsed.areas)) return null;

	const areas: RiskAreaRecord[] = [];
	for (const a of parsed.areas) {
		if (typeof a === "object" && a !== null && "path" in a) {
			const ra = a as Record<string, unknown>;
			if (typeof ra.path === "string" && typeof ra.line_start === "number" && typeof ra.line_end === "number") {
				areas.push({
					tenant_id: ra.tenant_id as string,
					owner: ra.owner as string,
					repo: ra.repo as string,
					path: ra.path as string,
					line_start: ra.line_start as number,
					line_end: ra.line_end as number,
					fixing_pr: ra.fixing_pr as string,
					bug_kind: ra.bug_kind as RiskAreaRecord["bug_kind"],
					severity_at_fix: ra.severity_at_fix as RiskAreaRecord["severity_at_fix"],
					created_at: ra.created_at as string,
				});
			}
		}
	}
	return areas;
}

/**
 * findRiskAreasTouching finds risk areas that overlap with a
 * given path and line range. Returns null on any failure.
 */
export async function findRiskAreasTouching(
	ctx: Ctx,
	deps: Deps,
	path: string,
	lineStart: number,
	lineEnd: number,
): Promise<RiskAreaRecord[] | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	if (!ctx.repoOwner || !ctx.repoName) return null;

	const parsed = await fetchRunJson<{ areas?: unknown }>(
		ctx,
		"risk-areas/find",
		{},
		deps,
		"risk-areas",
		{
			owner: ctx.repoOwner,
			repo: ctx.repoName,
			path,
			line_start: String(lineStart),
			line_end: String(lineEnd),
		},
	);
	if (!parsed.areas || !Array.isArray(parsed.areas)) return null;

	const areas: RiskAreaRecord[] = [];
	for (const a of parsed.areas) {
		if (typeof a === "object" && a !== null && "path" in a) {
			const ra = a as Record<string, unknown>;
			if (typeof ra.path === "string" && typeof ra.line_start === "number" && typeof ra.line_end === "number") {
				areas.push({
					tenant_id: ra.tenant_id as string,
					owner: ra.owner as string,
					repo: ra.repo as string,
					path: ra.path as string,
					line_start: ra.line_start as number,
					line_end: ra.line_end as number,
					fixing_pr: ra.fixing_pr as string,
					bug_kind: ra.bug_kind as RiskAreaRecord["bug_kind"],
					severity_at_fix: ra.severity_at_fix as RiskAreaRecord["severity_at_fix"],
					created_at: ra.created_at as string,
				});
			}
		}
	}
	return areas;
}

/**
 * buildRiskAreaBlock renders the risk area lens for a set of
 * overlapping risk areas. Returns "" when there are none.
 */
export function buildRiskAreaBlock(areas: RiskAreaRecord[]): string {
	if (areas.length === 0) return "";

	const bugKindLabel: Record<RiskAreaRecord["bug_kind"], string> = {
		"memory-safety": "Memory Safety",
		"concurrency": "Concurrency",
		"linkage": "Linkage / ABI",
		"logic": "Logic Error",
		"security": "Security",
		"performance": "Performance",
		"other": "Other",
	};

	const entries = areas.map((a) => {
		const kind = bugKindLabel[a.bug_kind] || a.bug_kind;
		return `- **${a.path}:${a.line_start}-${a.line_end}** (${kind}, ${a.severity_at_fix}) — fixed in ${a.fixing_pr}`;
	}).join("\n");

	return [
		"## Known risk areas in this change",
		"",
		"The following locations have had bugs fixed in prior PRs.",
		"Pay special attention to these areas in your review.",
		"",
		entries,
		"",
	].join("\n");
}

/**
 * postRiskArea records a new risk area when a bug fix is merged.
 * Called at end-of-run for findings that were accepted and fixed.
 * Returns true on success, false on failure. Never throws.
 */
export async function postRiskArea(
	ctx: Ctx,
	deps: Deps,
	area: Omit<RiskAreaRecord, "tenant_id" | "created_at">,
): Promise<boolean> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return false;

	const body = JSON.stringify({
		owner: area.owner,
		repo: area.repo,
		path: area.path,
		line_start: area.line_start,
		line_end: area.line_end,
		fixing_pr: area.fixing_pr,
		bug_kind: area.bug_kind,
		severity_at_fix: area.severity_at_fix,
	});

	const result = await postWithRetry(
		ctx,
		"risk-areas",
		body,
		deps,
		"risk-areas",
	);
	return result !== null;
}

/**
 * recordRunRiskAreas posts risk areas for all accepted+fixed
 * findings in a run at end-of-run.
 */
export async function recordRunRiskAreas(
	ctx: Ctx,
	deps: Deps,
	findings: import("../types.ts").Finding[],
): Promise<void> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
	if (!ctx.repoOwner || !ctx.repoName) return;

	for (const f of findings) {
		if (!f.posted || f.verdict !== "confirmed" || !f.fix_applied) continue;
		if (!f.path || !f.line || f.line <= 0) continue;

		// Determine bug_kind from the finding's lens and tags
		const bugKind = inferBugKind(f);

		await postRiskArea(ctx, deps, {
			owner: ctx.repoOwner,
			repo: ctx.repoName,
			path: f.path,
			line_start: f.line,
			line_end: f.line_end || f.line,
			fixing_pr: `${ctx.repoOwner}/${ctx.repoName}#${ctx.prNumber}`,
			bug_kind: bugKind,
			severity_at_fix: f.severity || "follow-up",
		});
	}
}

/**
 * inferBugKind maps a finding's lens/tags to a bug_kind.
 * This mirrors the protected-subject veto vocabulary (BOOP-310).
 */
function inferBugKind(f: import("../types.ts").Finding): RiskAreaRecord["bug_kind"] {
	const lens = f.lens.toLowerCase();
	const headline = f.headline.toLowerCase();
	const rationale = f.rationale.toLowerCase();

	if (lens.includes("memory") || headline.includes("buffer") || headline.includes("overflow") ||
		rationale.includes("use-after-free") || rationale.includes("double-free")) {
		return "memory-safety";
	}
	if (lens.includes("concurrent") || lens.includes("race") || headline.includes("race") ||
		rationale.includes("data race") || rationale.includes("deadlock")) {
		return "concurrency";
	}
	if (lens.includes("link") || lens.includes("abi") || headline.includes("link") ||
		rationale.includes("symbol") || rationale.includes("abi")) {
		return "linkage";
	}
	if (lens.includes("security") || lens.includes("vuln") || headline.includes("injection") ||
		headline.includes("xss") || headline.includes("csrf") || rationale.includes("auth")) {
		return "security";
	}
	if (lens.includes("perform") || headline.includes("slow") || rationale.includes("n+1") ||
		rationale.includes("quadratic") || rationale.includes("allocation")) {
		return "performance";
	}
	// Default to logic for uncategorized bugs
	return "logic";
}