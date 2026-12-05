// The final local-review summary.
//
// The terminal summary is derived from the runner's final state and the
// stage progress state. It never infers a clean pass from the absence
// of an error: failed experts, coverage gaps, unanchored findings, and
// surfaced warnings all remain visible.

import { formatDuration } from "./progress.ts";
import type { RepoContext } from "../lib/repo_context.ts";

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
  /**
   * The repository's own skill loss: the discovery failed, or a
   * listed file could not be read.
   *
   * One object, derived once from the runner's repo context by
   * `repoSkillLossFromContext`, so a caller states the evidence in
   * the one shape this module defines. A caller that left the loss
   * out would report "complete" for a run that lost a repository
   * skill file, which is the shape #1405 was filed against.
   */
  repoSkillLoss: RepoSkillLoss;
  durationMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  artifactDir: string;
  model: string;
};

/**
 * The repository's own skill loss, in the shape the final summary
 * takes.
 */
export type RepoSkillLoss = {
  /** The discovery query failed: the runner could not list the
   *  tracked skill files, so an empty skill list proves nothing about
   *  what the repository ships. */
  repoSkillDiscoveryFailed: boolean;
  /** Tracked repo skill files the runner listed but could not read.
   *  Each one is a skill file the repository ships and the prompt
   *  never saw. */
  repoSkillFilesUnreadable: number;
};

/**
 * The loss the runner's repository context carries, in the shape the
 * final summary takes.
 *
 * This is the one place the runner's `RepoContext` becomes a summary
 * field, so the field names are pinned here rather than in the script
 * that assembles the input. `omitted` is not a loss: those files were
 * found and dropped by a cap on purpose. `discoveryFailed` and
 * `unreadable` are the loss: the runner either never learned what the
 * repository ships, or knew and could not read it.
 */
export function repoSkillLossFromContext(
  context: RepoContext | null | undefined,
): RepoSkillLoss {
  return {
    repoSkillDiscoveryFailed: context?.discoveryFailed === true,
    repoSkillFilesUnreadable: context?.unreadable ?? 0,
  };
}

/**
 * The repository's own skill files did not reach the prompt.
 *
 * Two ways to lose them: the discovery query failed (the runner never
 * learned what the repository ships), or a listed file could not be
 * read (the runner knew and could not use it). Either way the review
 * covered less than the repository asked for, so the run reads as
 * degraded. A repository with no skill files at all loses nothing and
 * is not a degradation.
 */
export function hasRepoSkillLoss(loss: RepoSkillLoss): boolean {
  return loss.repoSkillDiscoveryFailed || loss.repoSkillFilesUnreadable > 0;
}

/**
 * The local coverage status.
 *
 * The run's own coverage claim is the baseline, but the local evidence
 * wins: a gap, a failed expert, an unanchored finding, a degraded
 * classifier, or a lost repo skill file means the review covered less
 * than "complete" whatever the summary reported.
 *
 * `repoSkillLost` is required, not optional: a caller that left it
 * out would receive "complete" for a run that lost a repository skill
 * file, which is the shape #1405 was filed against. The caller states
 * the evidence; it cannot omit it by accident.
 */
export function resolveCoverage(input: {
  gaps: number;
  failedExperts: number;
  unanchored: number;
  classifierDegraded: boolean;
  runCoverage: string | null;
  repoSkillLost: boolean;
}): string {
  if (
    input.gaps > 0 ||
    input.failedExperts > 0 ||
    input.unanchored > 0 ||
    input.classifierDegraded ||
    input.repoSkillLost
  ) {
    return "degraded";
  }
  return input.runCoverage || "complete";
}

/**
 * The coverage the local summary claims, and the repository skill loss
 * behind it, read from the runner's own state.
 *
 * One function for the whole leg, so a test can run a real repository
 * context through it: the context to loss mapping, and the loss to
 * the coverage claim, are both executed rather than re-implemented in
 * the test. The caller (the local review script) only has to hand
 * over the runner's context.
 */
export function resolveRunCoverage(input: {
  gaps: number;
  failedExperts: number;
  unanchored: number;
  classifierDegraded: boolean;
  runCoverage: string | null;
  repoContext: RepoContext | null | undefined;
}): { coverage: string; repoSkillLoss: RepoSkillLoss } {
  const repoSkillLoss = repoSkillLossFromContext(input.repoContext);
  const coverage = resolveCoverage({
    gaps: input.gaps,
    failedExperts: input.failedExperts,
    unanchored: input.unanchored,
    classifierDegraded: input.classifierDegraded,
    runCoverage: input.runCoverage,
    repoSkillLost: hasRepoSkillLoss(repoSkillLoss),
  });
  return { coverage, repoSkillLoss };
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

/**
 * The row that names a lost repo skill file. The loss is the point:
 * a run that loaded no repository skill files has to say so, not
 * print "Coverage: complete" (the 2026-12-04 retro, R2; #1405).
 */
function repoSkillLossText(loss: RepoSkillLoss): string {
  const parts: string[] = [];
  if (loss.repoSkillDiscoveryFailed) parts.push("discovery failed · 0 loaded");
  if (loss.repoSkillFilesUnreadable > 0) {
    parts.push(`${loss.repoSkillFilesUnreadable} file(s) unreadable`);
  }
  return parts.join(" · ");
}

/**
 * The run's own coverage claim, when it made one.
 *
 * An empty string is no claim, exactly like null. One place decides
 * that, so the status and the row cannot read it two ways.
 */
function coverageClaim(input: FinalSummaryInput): string | null {
  return input.coverage ? input.coverage : null;
}

/**
 * The coverage row. The run's own claim is the baseline, but the
 * local evidence wins: a gap, a failed expert, an unanchored
 * finding, or a lost repo skill file means the review covered less
 * than "complete", whatever the run reported. A row that says
 * "complete" while the status says "degraded" is the lie this module
 * exists to remove.
 */
function coverageRow(
  input: FinalSummaryInput,
  hasCoverageGap: boolean,
): string {
  if (input.coverageGaps > 0) return `${input.coverageGaps} gap(s)`;
  const claim = coverageClaim(input);
  // A run that says nothing about its coverage cannot be reported as
  // complete while the status reads degraded.
  if (hasCoverageGap && (claim === null || claim === "complete")) {
    return "degraded";
  }
  return claim || "complete";
}

export function buildFinalSummary(input: FinalSummaryInput): FinalSummary {
  const repoSkillLost = hasRepoSkillLoss(input.repoSkillLoss);
  const claim = coverageClaim(input);
  const hasCoverageGap =
    input.coverageGaps > 0 ||
    input.failedExperts > 0 ||
    input.unanchoredFindings > 0 ||
    repoSkillLost ||
    (claim !== null && claim !== "complete");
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
      value: coverageRow(input, hasCoverageGap),
    },
    ...(repoSkillLost
      ? [
          {
            label: "Repo skills",
            value: repoSkillLossText(input.repoSkillLoss),
          },
        ]
      : []),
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
