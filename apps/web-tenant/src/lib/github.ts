/**
 * The outbound GitHub URL for a PR. owner/repo arrive decoded from the
 * route (or as store values), so they are encoded here exactly once,
 * the same way every API call on the page encodes them.
 */
export function githubPullURL(owner: string, repo: string, number: number): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`;
}
