import type { CSSProperties } from "react";

import type { components } from "@boop/api-client";

/**
 * BOOP-285 D4: the tracked-PR review status badge. A
 * separate, additive primitive from RunStatusBadge — a PR's
 * review lifecycle (none → in_flight → reviewed/skipped/
 * failed) is a different axis from a run's execution
 * status, and collapsing them muddies both.
 */

export type PrStatusBadgeProps = {
  status: components["schemas"]["TrackedPRReviewStatus"];
};

const styles: Record<components["schemas"]["TrackedPRReviewStatus"], CSSProperties> = {
  none: { background: "var(--boop-status-neutral-bg, #eee)", color: "var(--boop-status-neutral-fg, #444)" },
  in_flight: { background: "var(--boop-status-running-bg, #e0ecff)", color: "var(--boop-status-running-fg, #1a4fa0)" },
  reviewed: { background: "var(--boop-status-succeeded-bg, #e2f5e9)", color: "var(--boop-status-succeeded-fg, #1a6b3c)" },
  skipped: { background: "var(--boop-status-neutral-bg, #eee)", color: "var(--boop-status-neutral-fg, #444)" },
  failed: { background: "var(--boop-status-failed-bg, #fdeaea)", color: "var(--boop-status-failed-fg, #a02020)" },
};

const labels: Record<components["schemas"]["TrackedPRReviewStatus"], string> = {
  none: "not reviewed",
  in_flight: "in flight",
  reviewed: "reviewed",
  skipped: "skipped",
  failed: "failed",
};

export function PrStatusBadge({ status }: PrStatusBadgeProps) {
  return (
    <span
      style={{
        display: "inline-block",
        padding: "0.1rem 0.5rem",
        borderRadius: "var(--boop-radius-sm, 3px)",
        fontSize: "var(--boop-font-size-xs, 0.75rem)",
        fontWeight: 600,
        ...styles[status],
      }}
    >
      {labels[status]}
    </span>
  );
}
