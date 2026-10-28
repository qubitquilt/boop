/**
 * prTitleMap indexes a PRs feed by `owner/repo#N` so a run can render
 * the PR title it belongs to. The home recent list and the runs feed
 * both join this way; the map is best-effort and a missing title falls
 * back to the bare key at the call site.
 *
 * This is a data join, not an API or formatter concern, so it lives in
 * its own module beside the other single-purpose helpers.
 */
export function prTitleMap(
  prs: { owner: string; repo: string; pr_number: number; title?: string }[],
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const pr of prs) {
    if (pr.title) {
      map[`${pr.owner}/${pr.repo}#${pr.pr_number}`] = pr.title;
    }
  }
  return map;
}
