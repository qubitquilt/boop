import type { ReactNode } from "react";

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

const palette: Record<StatusDotProps["status"], { fg: string; bg: string; border: string }> = {
  passed: {
    fg: "var(--boop-optional)",
    bg: "var(--boop-optional-bg)",
    border: "var(--boop-optional-border)",
  },
  attention: {
    fg: "var(--boop-blocking)",
    bg: "var(--boop-blocking-bg)",
    border: "var(--boop-blocking-border)",
  },
  info: {
    fg: "var(--boop-info)",
    bg: "var(--boop-status-running-bg)",
    border: "var(--boop-info)",
  },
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
  const p = palette[status];
  return (
    <span
      data-testid={`boop-status-dot-${status}`}
      style={{
        width: size,
        height: size,
        minWidth: size,
        borderRadius: "50%",
        display: "grid",
        placeItems: "center",
        color: p.fg,
        background: p.bg,
        border: `1px solid ${p.border}`,
        flexShrink: 0,
      }}
    >
      {icon ?? <Glyph status={status} size={size} />}
    </span>
  );
}
