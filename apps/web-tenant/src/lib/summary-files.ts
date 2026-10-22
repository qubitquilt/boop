// The summary tab's files-touched line.
//
// A summary artifact now leaves files_touched absent when the run
// could not resolve its review scope. Absence is "unknown", not
// "zero files": the old `(summary?.files_touched || derived).length
// || "0"` collapsed it into the same confident zero the runner
// stopped persisting. A pre-BOOP-124 run has no artifact at all and
// still uses the findings-derived list.

export type FilesTouchedLine = {
  /** False only for an artifact that did not record the set. */
  known: boolean;
  count: number;
};

/**
 * filesTouchedLine reports what the Coverage card may claim.
 *
 * `hasSummary` says whether the run has a summary artifact. With one,
 * an absent files_touched is unknown; with none, the derived list
 * stands in, as it did before the artifact existed.
 */
export function filesTouchedLine(
  hasSummary: boolean,
  summaryFiles: string[] | undefined,
  derivedFiles: string[],
): FilesTouchedLine {
  if (hasSummary && !Array.isArray(summaryFiles)) {
    return { known: false, count: 0 };
  }
  return {
    known: true,
    count: Array.isArray(summaryFiles) ? summaryFiles.length : derivedFiles.length,
  };
}
