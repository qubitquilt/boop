import type { CSSProperties, ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * The spend / usage / progress bar. 10px tall, 5px radius,
 * fills with the accent color. Used in the usage card, the
 * billing page, the budget settings, and the tenant home
 * meter — replacing 5+ hand-rolled implementations.
 */
export type SpendingBarProps = {
  /** 0–1 (clamped). */
  value: number;
  /** Optional color override; defaults to the primary. */
  color?: string;
  /** Bar height in px; defaults to 10. */
  height?: number;
  /** Track background; defaults to the border colour. */
  trackColor?: string;
  /**
   * Accessible name for the bar. The progressbar role needs one
   * (BOOP-478) — a caller that renders the bar without adjacent text
   * that names it passes a label.
   */
  ariaLabel?: string;
  style?: CSSProperties;
};

export function SpendingBar({
  value,
  color,
  height = 10,
  trackColor,
  ariaLabel,
  style,
}: SpendingBarProps): ReactNode {
  const pct = Math.min(1, Math.max(0, value));
  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={Math.round(pct * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn("relative overflow-hidden rounded-sm")}
      style={{
        height,
        background: trackColor ?? "var(--boop-border)",
        ...style,
      }}
    >
      <span
        className="block h-full rounded-[inherit] transition-[width] duration-200"
        style={{
          width: `${pct * 100}%`,
          background: color ?? "var(--boop-accent)",
        }}
      />
    </div>
  );
}
