import type { components } from "@boop/api-client";

/**
 * The GitHub PR state, separate from Boop's review status. Both the PR
 * feed and the PR hub render this chip; one map keeps them from
 * drifting apart on a future label change. The union comes from the
 * generated `TenantPR.state`, so a new wire value cannot be rendered
 * under a hand-written type.
 */
export type PRState = components["schemas"]["TenantPR"]["state"];

export const PR_STATE_LABELS: Record<PRState, string> = {
  open: "Open",
  closed: "Closed",
  merged: "Merged",
};
