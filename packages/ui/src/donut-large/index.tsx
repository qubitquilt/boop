import type { ReactNode } from "react";

/**
 * A 108px conic-gradient donut with a center label. Three
 * segment colors map to the three finding tiers (blocking /
 * followup / optional). Center label is the total; the
 * legend on the right carries the per-segment counts.
 */
export type DonutSegment = {
  label: string;
  value: number;
  /** Optional override color. Defaults to the tier palette. */
  color?: string;
  /** Override the legend swatch + label color. */
  legendColor?: string;
};

export type DonutLargeProps = {
  total: string;
  caption: string;
  segments: DonutSegment[];
  size?: number;
};

const tierColors = [
  "var(--boop-blocking)",
  "var(--boop-followup)",
  "var(--boop-optional)",
];

export function DonutLarge({
  total,
  caption,
  segments,
  size = 108,
}: DonutLargeProps): ReactNode {
  const total_value = segments.reduce((a, s) => a + s.value, 0);
  // Build the conic-gradient stops. A zero value segment still
  // gets a small slice (so the legend line is visually present
  // even when there's no data of that tier yet).
  let cursor = 0;
  const stops: string[] = [];
  segments.forEach((s, i) => {
    const frac = total_value > 0 ? s.value / total_value : 0;
    const next = cursor + frac * 100;
    const color = s.color ?? tierColors[i % tierColors.length];
    stops.push(`${color} ${cursor.toFixed(2)}% ${next.toFixed(2)}%`);
    cursor = next;
  });
  if (segments.length === 0) {
    stops.push(`var(--boop-border) 0% 100%`);
  }
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: `${size + 16}px 1fr`,
        alignItems: "center",
        gap: "var(--boop-spacing-lg)",
        padding: "var(--boop-spacing-lg)",
      }}
    >
      <div
        style={{
          width: size,
          height: size,
          borderRadius: "50%",
          background: `conic-gradient(${stops.join(", ")})`,
          WebkitMask:
            "radial-gradient(circle, transparent 0 48%, black 50%)",
          mask: "radial-gradient(circle, transparent 0 48%, black 50%)",
        }}
        aria-hidden
      />
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        <strong
          style={{
            color: "var(--boop-fg)",
            fontSize: "var(--boop-font-size-lg)",
            fontWeight: 540,
          }}
        >
          {total}
        </strong>
        <span
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
          }}
        >
          {caption}
        </span>
      </div>
    </div>
  );
}
