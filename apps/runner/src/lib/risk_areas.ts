// Risk areas (BOOP-326): locations in the codebase where merged
// bugs were patched. The runner reads risk areas when a new
// change touches a known bug location and can dispatch a "risk
// area" lens for focused review.

import { fetchRunJson, postRunJson } from "./dashboard.ts";
import { normalizeRepoPath } from "./git.ts";
import type { Ctx, Deps, Finding } from "../types.ts";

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
 * normalizePath strips the leading "./" and the trailing slash so
 * two spellings of the same repository path compare equal.
 *
 * The diff reports "src/lib/foo.ts"; a selection result or a
 * hand-written config can carry "./src/lib/foo.ts". Without this
 * the comparison is exact string equality and the risk area is
 * silently dropped for one of the two spellings.
 *
 * The implementation lives in `lib/git.ts` (`normalizeRepoPath`)
 * — path normalization is a repository concern, and two copies of
 * it would drift.
 */
export { normalizeRepoPath as normalizePath } from "./git.ts";

/**
 * areasTouchingPath filters risk areas down to the ones whose line
 * range overlaps the changed range in one path.
 *
 * Overlap, not equality: an area recorded at lines 10-14 fires for
 * an edit at line 12, and an area at 10-14 does NOT fire for an
 * edit at line 200 of the same file. A whole-file comparison would
 * fire for both, which is the "known risk area" signal turning into
 * noise on every change to a file that ever had a bug.
 */
export function areasTouchingPath(
	areas: RiskAreaRecord[],
	path: string,
	lineStart: number,
	lineEnd: number,
): RiskAreaRecord[] {
	const target = normalizeRepoPath(path);
	if (!target) return [];
	const from = lineStart > 0 ? lineStart : 1;
	const to = lineEnd >= from ? lineEnd : from;
	return areas.filter((a) => {
		if (normalizeRepoPath(a.path) !== target) return false;
		return a.line_end >= from && a.line_start <= to;
	});
}

/**
 * RISK_AREAS_MAX_BLOCK caps the risk areas rendered into a prompt
 * block.
 *
 * The list is per-repo and unbounded in principle: a long-lived repo
 * accumulates a risk area per bug ever fixed, and the block is
 * prepended to every expert prompt. Without a cap the block's cost
 * grows with the repo's history — the same reason learningsBlock
 * renders a TOC instead of the body.
 */
export const RISK_AREAS_MAX_BLOCK = 20;

/**
 * changedLineRanges returns the new-side line ranges the review
 * touches, per path.
 *
 * The git invocation and the hunk parsing live in `lib/git.ts`
 * (`changedLineRanges` there) — git concerns belong with the rest
 * of the git code, not inside a feature module. This re-export
 * keeps the risk-area consumer's import list honest.
 */
export { changedLineRanges } from "./git.ts";

/**
 * fetchRiskAreasForRepo reads all risk areas for a repository.
 * Returns null on any failure.
 *
 * The receiver answers with a BARE ARRAY (a top-level JSON list),
 * not an object envelope. The reader checks for that shape
 * explicitly: an envelope mismatch here is invisible — the parse
 * succeeds, the array check fails, and the feature reads as "no risk
 * areas" while the receiver holds rows.
 */
export async function fetchRiskAreasForRepo(
	ctx: Ctx,
	deps: Deps,
): Promise<RiskAreaRecord[] | null> {
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
	if (!ctx.prOwner || !ctx.prRepo) return null;

	const parsed = await fetchRunJson<unknown>(
		ctx,
		"risk-areas/repo",
		null,
		deps,
		"risk-areas",
		{ owner: ctx.prOwner, repo: ctx.prRepo },
	);
	if (!Array.isArray(parsed)) return null;

	const areas: RiskAreaRecord[] = [];
	for (const a of parsed) {
		if (typeof a !== "object" || a === null) continue;
		const ra = a as Record<string, unknown>;
		if (
			typeof ra.path !== "string" ||
			typeof ra.line_start !== "number" ||
			typeof ra.line_end !== "number"
		) {
			continue;
		}
		areas.push({
			tenant_id: typeof ra.tenant_id === "string" ? ra.tenant_id : "",
			owner: typeof ra.owner === "string" ? ra.owner : "",
			repo: typeof ra.repo === "string" ? ra.repo : "",
			path: ra.path,
			line_start: ra.line_start,
			line_end: ra.line_end,
			fixing_pr: typeof ra.fixing_pr === "string" ? ra.fixing_pr : "",
			bug_kind: ra.bug_kind as RiskAreaRecord["bug_kind"],
			severity_at_fix: ra.severity_at_fix as RiskAreaRecord["severity_at_fix"],
			created_at: typeof ra.created_at === "string" ? ra.created_at : "",
		});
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
	if (!ctx.prOwner || !ctx.prRepo) return null;

	const parsed = await fetchRunJson<unknown>(
		ctx,
		"risk-areas/find",
		null,
		deps,
		"risk-areas",
		{
			owner: ctx.prOwner,
			repo: ctx.prRepo,
			path,
			line_start: String(lineStart),
			line_end: String(lineEnd),
		},
	);
	if (!Array.isArray(parsed)) return null;

	const areas: RiskAreaRecord[] = [];
	for (const a of parsed) {
		if (typeof a !== "object" || a === null) continue;
		const ra = a as Record<string, unknown>;
		if (
			typeof ra.path !== "string" ||
			typeof ra.line_start !== "number" ||
			typeof ra.line_end !== "number"
		) {
			continue;
		}
		areas.push({
			tenant_id: typeof ra.tenant_id === "string" ? ra.tenant_id : "",
			owner: typeof ra.owner === "string" ? ra.owner : "",
			repo: typeof ra.repo === "string" ? ra.repo : "",
			path: ra.path,
			line_start: ra.line_start,
			line_end: ra.line_end,
			fixing_pr: typeof ra.fixing_pr === "string" ? ra.fixing_pr : "",
			bug_kind: ra.bug_kind as RiskAreaRecord["bug_kind"],
			severity_at_fix: ra.severity_at_fix as RiskAreaRecord["severity_at_fix"],
			created_at: typeof ra.created_at === "string" ? ra.created_at : "",
		});
	}
	return areas;
}

/**
 * capRiskAreas bounds the list the prompt block carries.
 *
 * The block is prepended to every expert prompt, so an unbounded
 * list would grow with the repo's bug history — the same reason
 * `learningsBlock` renders a table of contents instead of the body.
 *
 * It lives here, not in the stage that calls it, so the rule has
 * one owner and a test can exercise it without standing up the
 * whole workflow.
 */
export function capRiskAreas(areas: RiskAreaRecord[]): RiskAreaRecord[] {
	return areas.slice(0, RISK_AREAS_MAX_BLOCK);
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

	const result = await postRunJson(
		ctx,
		"risk-areas",
		{
			owner: area.owner,
			repo: area.repo,
			path: area.path,
			line_start: area.line_start,
			line_end: area.line_end,
			fixing_pr: area.fixing_pr,
			bug_kind: area.bug_kind,
			severity_at_fix: area.severity_at_fix,
		},
		deps,
		"risk-areas",
	);
	return result !== null;
}

/**
 * recordRunRiskAreas posts risk areas for all accepted+fixed
 * findings in a run at end-of-run.
 *
 * A finding is recorded when it was POSTED (no rejected_reason) and
 * the validator CONFIRMED it. A rejected finding never reached the
 * author, so it is not a bug that was ever fixed, and a finding the
 * validator never judged carries no verdict at all.
 *
 * Returns the counts the caller logs: written, skipped, failed. A
 * count of "findings seen" would read as "records written" in the
 * job log even when every write failed.
 */
export async function recordRunRiskAreas(
	ctx: Ctx,
	deps: Deps,
	findings: Finding[],
): Promise<{ written: number; skipped: number; failed: number }> {
	const counts = { written: 0, skipped: 0, failed: 0 };
	if (!ctx.dashboardUrl || !ctx.dashboardToken) return counts;
	if (!ctx.prOwner || !ctx.prRepo) return counts;

	for (const f of findings) {
		if (f.rejected_reason || f.validatorVerdict !== "confirmed") {
			counts.skipped++;
			continue;
		}
		if (!f.path || !f.line || f.line <= 0) {
			counts.skipped++;
			continue;
		}

		const bugKind = inferBugKind(f);

		const ok = await postRiskArea(ctx, deps, {
			owner: ctx.prOwner,
			repo: ctx.prRepo,
			path: f.path,
			line_start: f.line,
			line_end: f.line,
			fixing_pr: `${ctx.prOwner}/${ctx.prRepo}#${ctx.prNumber}`,
			bug_kind: bugKind,
			severity_at_fix: f.severity || "follow-up",
		});
		if (ok) counts.written++;
		else counts.failed++;
	}
	return counts;
}

/**
 * inferBugKind maps a finding's lens/tags to a bug_kind.
 * This mirrors the protected-subject veto vocabulary (BOOP-310).
 */
function inferBugKind(f: Finding): RiskAreaRecord["bug_kind"] {
	const lens = f.expert.toLowerCase();
	const headline = f.title.toLowerCase();
	const rationale = f.body.toLowerCase();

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
