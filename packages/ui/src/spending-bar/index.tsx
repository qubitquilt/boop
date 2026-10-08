import type { CSSProperties, ReactNode } from "react";

/**
 * The spend / usage / progress bar. 10px tall, 5px radius,
 * fills with the accent color. Used in the usage card, the
 * billing page, the budget settings, and the tenant home
 * meter — replacing 5+ hand-rolled implementations.
 */
export type SpendingBarProps = {
  /** 0–1 (clamped). */
  value: number;
  /** Optional color override; defaults to --boop-accent. */
  color?: string;
  /** Bar height in px; defaults to 10. */
  height?: number;
  /** Track background; defaults to --boop-border. */
  trackColor?: string;
  style?: CSSProperties;
};

export function SpendingBar({
  value,
  color,
  height = 10,
  trackColor,
  style,
}: SpendingBarProps): ReactNode {
  const pct = Math.min(1, Math.max(0, value));
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(pct * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      style={{
        position: "relative",
        height,
        background: trackColor ?? "var(--boop-border)",
        borderRadius: "var(--boop-radius-pill)",
        overflow: "hidden",
        ...style,
      }}
    >
      <span
        style={{
          display: "block",
          width: `${pct * 100}%`,
          height: "100%",
          background: color ?? "var(--boop-accent)",
          borderRadius: "inherit",
          transition: "width 0.2s ease",
        }}
      />
    </div>
  );
}
