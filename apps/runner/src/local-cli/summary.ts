// The final local-review summary.
//
// The terminal summary is derived from the runner's final state and the
// stage progress state. It never infers a clean pass from the absence
// of an error: failed experts, coverage gaps, unanchored findings, and
// surfaced warnings all remain visible.

import { formatDuration } from "./progress.ts";

export type FinalSummaryInput = {
  ok: boolean;
  confidence: string | null;
  verdict: string | null;
  coverage: string | null;
  openBlocking: number;
  findingsKept: number;
  findingsRejected: number;
  inlineCount: number;
  failedExperts: number;
  coverageGaps: number;
  unanchoredFindings: number;
  warningCount: number;
  warningMessages?: string[];
  durationMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  artifactDir: string;
  model: string;
};

/**
 * The local coverage status.
 *
 * The run's own coverage claim is the baseline, but the local evidence
 * wins: a gap, a failed expert, an unanchored finding, or a degraded
 * classifier means the review covered less than "complete" whatever the
 * summary reported.
 */
export function resolveCoverage(input: {
  gaps: number;
  failedExperts: number;
  unanchored: number;
  classifierDegraded: boolean;
  runCoverage: string | null;
}): string {
  if (
    input.gaps > 0 ||
    input.failedExperts > 0 ||
    input.unanchored > 0 ||
    input.classifierDegraded
  ) {
    return "degraded";
  }
  return input.runCoverage || "complete";
}

export type FinalSummary = {
  status: "complete" | "degraded" | "failed";
  headline: string;
  rows: Array<{ label: string; value: string }>;
  warnings: string[];
};

function usd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function integer(value: number): string {
  return value.toLocaleString("en-US");
}

function compact(value: string, max = 180): string {
  const oneLine = value
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export function buildFinalSummary(input: FinalSummaryInput): FinalSummary {
  const hasCoverageGap =
    input.coverageGaps > 0 ||
    input.failedExperts > 0 ||
    input.unanchoredFindings > 0 ||
    (input.coverage !== null && input.coverage !== "complete");
  // A degraded review is still a completed artifact and exits zero;
  // only a thrown or parse-failed run is a failed exit. The explicit
  // status keeps reduced coverage from reading as a clean pass.
  const status = !input.ok
    ? "failed"
    : hasCoverageGap
      ? "degraded"
      : "complete";

  const verdict = input.verdict || (input.ok ? "complete" : "failed");
  const confidence = input.confidence ? ` · ${input.confidence} confidence` : "";
  const headline = `${verdict}${confidence}`;

  const rows: FinalSummary["rows"] = [
    {
      label: "Status",
      value: status,
    },
    {
      label: "Findings",
      value: `${input.findingsKept} kept · ${input.findingsRejected} rejected`,
    },
    {
      label: "Inline comments",
      value: String(input.inlineCount),
    },
    {
      label: "Coverage",
      value:
        input.coverageGaps > 0
          ? `${input.coverageGaps} gap(s)`
          : input.coverage || (hasCoverageGap ? "degraded" : "complete"),
    },
    {
      label: "Experts",
      value:
        input.failedExperts > 0
          ? `${input.failedExperts} failed`
          : "all completed",
    },
    {
      label: "Warnings",
      value: String(input.warningCount),
    },
    {
      label: "Duration",
      value: formatDuration(input.durationMs),
    },
    {
      label: "Usage",
      value: `${integer(input.inputTokens)} in · ${integer(input.outputTokens)} out · ${usd(input.costUsd)}`,
    },
    {
      label: "Model",
      value: input.model,
    },
    {
      label: "Artifact",
      value: input.artifactDir,
    },
  ];

  if (input.unanchoredFindings > 0) {
    rows.splice(2, 0, {
      label: "Unanchored",
      value: `${input.unanchoredFindings} finding(s)`,
    });
  }
  if (input.openBlocking > 0) {
    rows.splice(2, 0, {
      label: "Open blockers",
      value: String(input.openBlocking),
    });
  }

  return {
    status,
    headline,
    rows,
    warnings: (input.warningMessages || [])
      .slice(0, 3)
      .map((warning) => compact(warning)),
  };
}

export function formatFinalSummary(summary: FinalSummary): string[] {
  const lines = [`[review] ${summary.headline}`];
  for (const row of summary.rows) {
    lines.push(`[review]   ${row.label}: ${row.value}`);
  }
  return lines;
}
