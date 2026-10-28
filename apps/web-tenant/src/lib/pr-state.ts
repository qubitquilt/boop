/**
 * The GitHub PR state, separate from Boop's review status. Both the PR
 * feed and the PR hub render this chip; one map keeps them from
 * drifting apart on a future label change.
 */
export type PRState = "open" | "closed" | "merged";

export const PR_STATE_LABELS: Record<PRState, string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
};
