// Fixable-finding selection + diff bounds (BOOP-398).
//
// The trust-critical core of the auto-fix wave, as pure functions:
// which findings may be auto-fixed, and what diff may ship. No I/O,
// no agent, no git — the module the rest of the wave leans on, and
// the one whose tests must read like a contract.
//
// The maintainer set the scope on 2026-10-11: confident/mechanical
// fixes only. Auto-committing a wrong "fix" to someone's branch is
// the trust risk, so the selection is deliberately conservative:
//
//   - Optional tier: always in. Nits and cleanup are what auto-fix
//     is for.
//   - Follow-up: never. These need judgment by definition.
//   - Blocking: not structurally selected. v1 lets the fixer
//     agent's prompt-level gate decide per finding (fix only when
//     mechanical and provable by the suite). A structural `fixable`
//     marker in the findings contract is the follow-up if the
//     dogfood shows the agent gate over- or under-selects. This
//     keeps the selection structural and honest: tier + denylist +
//     dedupe here, semantics in the prompt.
//   - Info: never. An observation, not a change request.
//
// The write-side path denylist mirrors the read-side predicate
// `tools.ts` applies to `read_file` (via isSetupManifestPath) — same
// shape, opposite direction: the read side keeps the model from
// reading runner-owned files; this side keeps the fixer from
// editing the paths where an edit does the most damage. A finding
// on a denied path is reported as skipped-with-reason in the fix
// summary, never silently dropped.

import type { Finding } from "../types.ts";

/** One selected fix task: the finding the fixer will attempt. */
export type FixTask = Finding;

/** A finding the selection refused, with the reason the summary quotes. */
export type SkippedFinding = {
  finding: Finding;
  reason: string;
};

export type FixSelection = {
  fixable: FixTask[];
  skipped: SkippedFinding[];
};

export type FixSelectionCaps = {
  /**
   * Path deny predicate override (tests). Production passes nothing
   * and gets deniedFixPathReason below.
   */
  denyPath?: (repoPath: string) => string | null;
};

/**
 * Select the findings the auto-fix pass may attempt. Deterministic:
// input order is output order; dedupe keeps the first occurrence
 * per (path, line).
 */
export function selectFixableFindings(
  findings: readonly Finding[],
  caps: FixSelectionCaps = {},
): FixSelection {
  const denyPath = caps.denyPath ?? deniedFixPathReason;
  const fixable: FixTask[] = [];
  const skipped: SkippedFinding[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (finding.severity !== "optional") {
      skipped.push({
        finding,
        reason: `${finding.severity} findings are not auto-fixed (v1 fixes Optional tier only; Blocking is the fixer agent's call, Follow-up and Info need judgment)`,
      });
      continue;
    }
    if (typeof finding.path !== "string" || typeof finding.line !== "number") {
      skipped.push({ finding, reason: "no path:line anchor to fix at" });
      continue;
    }
    const denied = denyPath(finding.path);
    if (denied) {
      skipped.push({ finding, reason: denied });
      continue;
    }
    const key = `${finding.path}:${finding.line}`;
    if (seen.has(key)) {
      skipped.push({
        finding,
        reason: `duplicate anchor (${key}); an earlier finding already covers it`,
      });
      continue;
    }
    seen.add(key);
    fixable.push(finding);
  }
  return { fixable, skipped };
}

/**
 * The write-side path denylist. Returns the skip reason for a denied
 * path, or null when the path is fixable. Rules, in check order:
 *
 *   - `.github/workflows/` — CI config; a wrong edit ships with the
 *     next push to every branch the workflow runs on.
 *   - vendored dirs (`vendor/`, `third_party/`) — not the PR's code;
 *     a "fix" there is an upstream patch nobody asked for.
 *   - lockfiles (basename contains `lock`, or `go.sum`) — generated
 *     files; a hand edit desyncs them from their manifests.
 *   - `.env*` — environment files; often secret-bearing, always
 *     environment-specific.
 *   - secrets-shaped basenames (`*.pem`, `id_rsa*`, `credentials*`,
 *     basename containing `secret`) — the fixer must never rewrite
 *     a credential file, even when a finding points at one.
 *
 * The rules over-deny on purpose: a skipped finding is reported in
 * the fix summary, so over-denial costs a fix; under-denial costs a
 * commit to someone's branch.
 */
export function deniedFixPathReason(repoPath: string): string | null {
  const norm = repoPath.replaceAll("\\", "/");
  const segments = norm.split("/");
  const base = (segments[segments.length - 1] ?? norm).toLowerCase();
  if (segments[0] === ".github" && segments[1] === "workflows") {
    return "path is on the auto-fix denylist (CI workflow)";
  }
  if (segments.some((s) => s === "vendor" || s === "third_party")) {
    return "path is on the auto-fix denylist (vendored code)";
  }
  if (base.includes("lock") || base === "go.sum") {
    return "path is on the auto-fix denylist (lockfile)";
  }
  if (base.startsWith(".env")) {
    return "path is on the auto-fix denylist (environment file)";
  }
  if (
    base.endsWith(".pem") ||
    base.startsWith("id_rsa") ||
    base.startsWith("credentials") ||
    base.includes("secret")
  ) {
    return "path is on the auto-fix denylist (secret-shaped path)";
  }
  return null;
}

// --- diff bounds ---------------------------------------------------------

/** One file's added/deleted line counts, as `git diff --numstat` reports. */
export type Numstat = { path: string; added: number; deleted: number };

export type DiffBoundsCaps = {
  maxFiles: number;
  maxLines: number;
};

/** One exceeded cap, machine-readable for the fix summary to quote verbatim. */
export type DiffBoundViolation = {
  cap: "max_files" | "max_lines";
  limit: number;
  actual: number;
};

export type DiffBoundsResult =
  | { ok: true; files: number; changedLines: number }
  | { ok: false; violations: DiffBoundViolation[]; files: number; changedLines: number };

/**
 * Enforce the diff bounds (BOOP_AUTOFIX_MAX_FILES / MAX_LINES) over
 * a numstat. Changed lines = added + deleted across every file — a
 * line the fix touched counts once, whether it wrote or deleted it.
 * Binary files (numstat renders "-" for both counts) must be
 * normalized by the caller before they get here.
 */
export function enforceDiffBounds(
  numstat: readonly Numstat[],
  caps: DiffBoundsCaps,
): DiffBoundsResult {
  const files = numstat.length;
  const changedLines = numstat.reduce(
    (sum, n) => sum + Math.max(0, n.added) + Math.max(0, n.deleted),
    0,
  );
  const violations: DiffBoundViolation[] = [];
  if (files > caps.maxFiles) {
    violations.push({ cap: "max_files", limit: caps.maxFiles, actual: files });
  }
  if (changedLines > caps.maxLines) {
    violations.push({ cap: "max_lines", limit: caps.maxLines, actual: changedLines });
  }
  if (violations.length > 0) {
    return { ok: false, violations, files, changedLines };
  }
  return { ok: true, files, changedLines };
}
