import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The 19px status dot — passed (green) or attention (orange).
 * Sits at the head of a list row (review list, run row). The
 * bigger 23px variant is used in the detail-panel title row.
 */
export type StatusDotProps = {
  status: "passed" | "attention" | "info";
  size?: 19 | 23 | 30;
  /** Optional override icon; defaults to check / activity. */
  icon?: ReactNode;
};

const palette: Record<StatusDotProps["status"], string> = {
  passed: "text-tier-optional bg-tier-optional-bg border-tier-optional-border",
  attention: "text-tier-blocking bg-tier-blocking-bg border-tier-blocking-border",
  info: "text-tier-info bg-tier-info-bg border-tier-info-border",
};

function Glyph({ status, size }: { status: StatusDotProps["status"]; size: number }) {
  if (status === "passed") {
    return (
      <svg width={size * 0.65} height={size * 0.65} viewBox="0 0 24 24" fill="none">
        <path
          d="m5 12 4 4L19 6"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size * 0.65} height={size * 0.65} viewBox="0 0 24 24" fill="none">
      <path
        d="M3 12h3l2.1-5 3.8 10 2.2-5H21"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function StatusDot({ status, size = 19, icon }: StatusDotProps): ReactNode {
  return (
    <span
      data-testid={`boop-status-dot-${status}`}
      style={{ width: size, height: size, minWidth: size }}
      className={cn(
        "grid shrink-0 place-items-center rounded-full border",
        palette[status],
      )}
    >
      {icon ?? <Glyph status={status} size={size} />}
    </span>
  );
}
