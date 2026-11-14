// #1006: compare a live review attempt against a source attempt on the
// same frozen inputs.
//
// The source half comes from the receiver's attempt-findings snapshot
// taken when that attempt finished; the target half is the batch this
// run just produced. The report names both attempts' input,
// configuration and code digests plus provider/model, so a change in
// findings is attributable to configuration rather than input drift.
// Matching uses the existing cross-run finding identity — the
// provenance key (lens | normalized path | normalized title) — because
// the per-run finding id is a positional label minted fresh each run.
// A finding without a path or title has no stable identity; it is
// reported as unkeyed rather than guessed into a pair.

import { runUrl } from "./dashboard.ts";
import { provenanceKey } from "./relevance_provenance.ts";
import type { Ctx, Deps, FetchLike, Finding } from "../types.ts";
import type { ReviewAttempt } from "./attempt.ts";

const COMPARE_TIMEOUT_MS = 5000;

type AttemptFindingWire = {
  id?: unknown;
  lens?: unknown;
  severity?: unknown;
  kind?: unknown;
  path?: unknown;
  line?: unknown;
  headline?: unknown;
  rationale?: unknown;
  posted?: unknown;
  rejected_reason?: unknown;
  reject_stage?: unknown;
  validator_reason?: unknown;
  validator_verdict?: unknown;
  adversary_verdict?: unknown;
  adversary_reason?: unknown;
};

export type ComparisonFinding = {
  id: string;
  key: string;
  lens: string;
  severity: string;
  kind: string;
  path: string;
  line: number;
  headline: string;
  rationale: string;
  posted: boolean;
  rejectedReason: string;
};

export type AttemptComparisonReport = {
  version: 1;
  kind: "attempt-comparison";
  run_id: string;
  source_run_id: string;
  source_attempt: number;
  target_attempt: number;
  input_digest: string;
  configuration_digest: string;
  code_digest: string;
  source_input_digest: string;
  source_configuration_digest: string;
  source_code_digest: string;
  inputs_match: boolean;
  provider: string;
  model: string;
  source_provider: string;
  source_model: string;
  findings: {
    added: ComparisonFinding[];
    removed: ComparisonFinding[];
    changed: Array<{ key: string; source: ComparisonFinding; target: ComparisonFinding; fields: string[] }>;
    unchanged: ComparisonFinding[];
    unkeyed: { source: ComparisonFinding[]; target: ComparisonFinding[] };
  };
  counts: {
    source: number;
    target: number;
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
  };
};

/** comparisonFinding projects a runner finding onto the report's fields. */
export function comparisonFinding(f: Finding): ComparisonFinding {
  return {
    id: f.id,
    key: provenanceKey(f),
    lens: f.expert || "",
    severity: f.severity || "",
    kind: f.kind || "",
    path: f.path || "",
    line: f.line ?? 0,
    headline: f.title || "",
    rationale: f.body || "",
    posted: !f.rejected_reason,
    rejectedReason: f.rejected_reason || "",
  };
}

const CHANGED_FIELDS: ReadonlyArray<keyof ComparisonFinding> = [
  "severity",
  "kind",
  "path",
  "line",
  "headline",
  "rationale",
  "posted",
  "rejectedReason",
];

/** compareBucketRows orders duplicate-key rows by line, then id/prose. */
function compareBucketRows(a: ComparisonFinding, b: ComparisonFinding): number {
  return (
    a.line - b.line ||
    a.id.localeCompare(b.id) ||
    a.headline.localeCompare(b.headline) ||
    a.rationale.localeCompare(b.rationale)
  );
}

/**
 * compareAttemptFindings builds the per-finding difference between a
 * source attempt's findings and the target run's findings. The source
 * and target digests/provider/model come from the acquired attempts.
 */
export function compareAttemptFindings(
  source: Finding[],
  target: Finding[],
  sourceAttempt: Pick<
    ReviewAttempt,
    | "attempt"
    | "inputDigest"
    | "configurationDigest"
    | "codeDigest"
    | "sourceRunID"
    | "model"
    | "provider"
  >,
  targetAttempt: Pick<
    ReviewAttempt,
    "attempt" | "inputDigest" | "configurationDigest" | "codeDigest" | "model" | "provider"
  >,
  runID: string,
): AttemptComparisonReport {
  const sourceRows = source.map(comparisonFinding);
  const targetRows = target.map(comparisonFinding);
  // The provenance key is line-independent, so two findings can share it.
  // Group by key instead of overwriting, and pair the buckets in a stable
  // order; an extra source row is removed and an extra target row is
  // added, preserving the batch's multiplicity.
  const sourceBuckets = new Map<string, ComparisonFinding[]>();
  const sourceUnkeyed: ComparisonFinding[] = [];
  for (const row of sourceRows) {
    if (row.key === "") {
      sourceUnkeyed.push(row);
      continue;
    }
    const bucket = sourceBuckets.get(row.key) || [];
    bucket.push(row);
    sourceBuckets.set(row.key, bucket);
  }
  const targetBuckets = new Map<string, ComparisonFinding[]>();
  const targetUnkeyed: ComparisonFinding[] = [];
  for (const row of targetRows) {
    if (row.key === "") {
      targetUnkeyed.push(row);
      continue;
    }
    const bucket = targetBuckets.get(row.key) || [];
    bucket.push(row);
    targetBuckets.set(row.key, bucket);
  }
  for (const bucket of sourceBuckets.values()) bucket.sort(compareBucketRows);
  for (const bucket of targetBuckets.values()) bucket.sort(compareBucketRows);

  const added: ComparisonFinding[] = [];
  const removed: ComparisonFinding[] = [];
  const changed: AttemptComparisonReport["findings"]["changed"] = [];
  const unchanged: ComparisonFinding[] = [];
  const keys = new Set([...sourceBuckets.keys(), ...targetBuckets.keys()]);
  for (const key of keys) {
    const sourceBucket = sourceBuckets.get(key) || [];
    const targetBucket = targetBuckets.get(key) || [];
    const paired = Math.min(sourceBucket.length, targetBucket.length);
    for (let i = 0; i < paired; i++) {
      const sourceRow = sourceBucket[i]!;
      const targetRow = targetBucket[i]!;
      const fields = CHANGED_FIELDS.filter((field) => sourceRow[field] !== targetRow[field]);
      if (fields.length > 0) changed.push({ key, source: sourceRow, target: targetRow, fields });
      else unchanged.push(targetRow);
    }
    for (let i = paired; i < targetBucket.length; i++) added.push(targetBucket[i]!);
    for (let i = paired; i < sourceBucket.length; i++) removed.push(sourceBucket[i]!);
  }

  const inputDigest = targetAttempt.inputDigest || "";
  const sourceInputDigest = sourceAttempt.inputDigest || "";
  return {
    version: 1,
    kind: "attempt-comparison",
    run_id: runID,
    source_run_id: sourceAttempt.sourceRunID || runID,
    source_attempt: sourceAttempt.attempt,
    target_attempt: targetAttempt.attempt,
    input_digest: inputDigest,
    configuration_digest: targetAttempt.configurationDigest,
    code_digest: targetAttempt.codeDigest,
    source_input_digest: sourceInputDigest,
    source_configuration_digest: sourceAttempt.configurationDigest,
    source_code_digest: sourceAttempt.codeDigest,
    // Both attempts are comparable only when the frozen input digest is
    // the same. A difference is recorded explicitly; the caller declines
    // to post the report when this is false.
    inputs_match: sourceInputDigest !== "" && inputDigest !== "" && sourceInputDigest === inputDigest,
    provider: targetAttempt.provider || "",
    model: targetAttempt.model || "",
    source_provider: sourceAttempt.provider || "",
    source_model: sourceAttempt.model || "",
    findings: { added, removed, changed, unchanged, unkeyed: { source: sourceUnkeyed, target: targetUnkeyed } },
    counts: {
      source: sourceRows.length,
      target: targetRows.length,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
    },
  };
}

/**
 * fetchAttemptFindings reads a finished attempt's snapshot from the
 * receiver. An unreachable or malformed read is null, not an empty list:
 * "no findings" and "could not read the source" are different facts.
 */
export async function fetchAttemptFindings(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  attempt: number,
): Promise<Finding[] | null> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return null;
  const url = `${runUrl(ctx, "attempts")}/${attempt}/findings`;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), COMPARE_TIMEOUT_MS);
    try {
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-BOOP-Runner-Token": ctx.dashboardToken,
        },
        signal: ac.signal,
      });
      if (res.status !== 200) {
        (deps.errlog || deps.log)("attempt-compare", "source attempt findings unavailable", {
          url,
          status: res.status,
        });
        return null;
      }
      // The abort must stay armed through the body read: headers arriving
      // is not the response arriving.
      const parsed = JSON.parse(await res.text()) as { findings?: unknown };
      if (!Array.isArray(parsed.findings)) {
        (deps.errlog || deps.log)("attempt-compare", "source attempt findings malformed", { url });
        return null;
      }
      return parsed.findings.map(attemptFindingFromWire);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    (deps.errlog || deps.log)("attempt-compare", "source attempt findings read failed", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

function attemptFindingFromWire(row: AttemptFindingWire): Finding {
  const str = (value: unknown): string => (typeof value === "string" ? value : "");
  const f: Finding = {
    id: str(row.id),
    expert: str(row.lens),
    severity: (str(row.severity) || "info") as Finding["severity"],
    title: str(row.headline),
    body: str(row.rationale),
  };
  if (typeof row.path === "string" && row.path !== "") f.path = row.path;
  if (typeof row.line === "number" && Number.isFinite(row.line)) f.line = row.line;
  if (typeof row.kind === "string" && row.kind !== "") f.kind = row.kind as Finding["kind"];
  if (row.posted === false && typeof row.rejected_reason === "string") {
    f.rejected_reason = row.rejected_reason;
  }
  if (typeof row.reject_stage === "string" && row.reject_stage !== "") {
    f.reject_stage = row.reject_stage as Finding["reject_stage"];
  }
  if (typeof row.validator_reason === "string" && row.validator_reason !== "") {
    f.validatorReason = row.validator_reason;
  }
  if (typeof row.validator_verdict === "string" && row.validator_verdict !== "") {
    f.validatorVerdict = row.validator_verdict as Finding["validatorVerdict"];
  }
  if (row.adversary_verdict === "drop" || row.adversary_verdict === "downgrade") {
    f.adversaryVerdict = row.adversary_verdict;
  }
  if (typeof row.adversary_reason === "string" && row.adversary_reason !== "") {
    f.adversaryReason = row.adversary_reason;
  }
  return f;
}

/**
 * recordAttemptComparison posts the report to the receiver. Best-effort:
 * the review has already posted its output, so a failed report is a lost
 * comparison, never a failed review.
 */
export async function recordAttemptComparison(
  ctx: Ctx,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  attempt: number,
  report: AttemptComparisonReport,
): Promise<boolean> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return false;
  const url = `${runUrl(ctx, "attempts")}/${attempt}/comparison`;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), COMPARE_TIMEOUT_MS);
    const res = await (deps.fetchImpl as FetchLike)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-BOOP-Runner-Token": ctx.dashboardToken,
      },
      body: JSON.stringify({
        source_run_id: report.source_run_id,
        source_attempt: report.source_attempt,
        report,
      }),
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (res.status < 200 || res.status >= 300) {
      (deps.errlog || deps.log)("attempt-compare", "comparison report not recorded", {
        url,
        status: res.status,
      });
      return false;
    }
    return true;
  } catch (err) {
    (deps.errlog || deps.log)("attempt-compare", "comparison report post failed", {
      url,
      err: String(err instanceof Error ? err.message : err),
    });
    return false;
  }
}
