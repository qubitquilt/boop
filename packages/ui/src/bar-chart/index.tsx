import type { ReactNode } from "react";

/**
 * A vertical bar chart with a faint horizontal grid. Mirrors
 * the prototype's `.bar-chart` — 12 bars, gradient fill, week
 * labels under every other bar.
 */
export type BarChartProps = {
  values: number[]; // 0–100, normalized
  labels?: string[]; // optional axis labels
};

export function BarChart({ values, labels }: BarChartProps): ReactNode {
  return (
    <div
      style={{
        height: 157,
        padding: "var(--boop-spacing-lg) var(--boop-spacing-lg) 0",
        display: "flex",
        alignItems: "flex-end",
        gap: 7,
        backgroundImage:
          "linear-gradient(var(--boop-border) 1px, transparent 1px)",
        backgroundSize: "100% 33%",
        backgroundPosition: "0 100%",
        backgroundRepeat: "no-repeat",
      }}
    >
      {values.map((h, i) => (
        <div
          key={i}
          style={{
            height: "100%",
            flex: 1,
            display: "flex",
            flexDirection: "column",
            justifyContent: "flex-end",
            alignItems: "center",
            gap: 7,
          }}
        >
          <span
            style={{
              width: "100%",
              maxWidth: 26,
              minHeight: 8,
              display: "block",
              background: "var(--boop-gradient-bar)",
              borderRadius: "3px 3px 1px 1px",
              opacity: 0.86,
              height: `${h}%`,
            }}
          />
          {labels?.[i] ? (
            <i
              style={{
                height: 10,
                color: "var(--boop-fg-disabled)",
                fontSize: "var(--boop-font-size-2xs)",
                fontStyle: "normal",
              }}
            >
              {labels[i]}
            </i>
          ) : null}
        </div>
      ))}
    </div>
  );
}
