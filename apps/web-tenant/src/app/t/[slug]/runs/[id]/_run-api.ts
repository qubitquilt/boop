import type { TenantRun } from "@boop/api-client/tenant";

/**
 * The run detail's receiver paths, in one place (BOOP-479 review F3).
 * Each tab reads through these helpers, so a receiver route change is
 * one edit rather than one per tab.
 */

export type RunSlice = "artifacts" | "findings" | "telemetry" | "feedback";

/** The run row itself: the detail page's own read. */
export function runApiPath(slug: string, runID: string): string {
  return `/api/tenants/${encodeURIComponent(slug)}/runs/${encodeURIComponent(runID)}`;
}

/** One tab's slice under the run. */
export function runSlicePath(
  slug: string,
  runID: string,
  slice: RunSlice,
): string {
  return `${runApiPath(slug, runID)}/${slice}`;
}

/** The summary artifact's presign under the run. */
export function runArtifactDownloadPath(
  slug: string,
  runID: string,
  artifactID: number,
): string {
  return `${runApiPath(slug, runID)}/artifacts/${artifactID}/download`;
}

/** The runs list filtered to a PR: the history tab's lineage source. */
export function runHistoryPath(
  slug: string,
  run: Pick<TenantRun, "owner" | "repo">,
): string {
  return `/api/tenants/${encodeURIComponent(slug)}/runs?owner=${encodeURIComponent(run.owner)}&repo=${encodeURIComponent(run.repo)}&limit=200`;
}
