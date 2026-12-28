import type { CSSProperties, ReactNode } from "react";

/**
 * BOOP-42 D2: zero-dep SVG chart primitives (extends the
 * BOOP-35 posture — no chart library, inline styles over
 * the token vars, renderable from server components).
 *
 *   - TimeSeriesChart: runs/cost per bucket, line or area.
 *   - BarSeriesChart:  dimension buckets (by-model, by-skill…).
 *
 * The charts are dumb: they take already-bucketed series
 * and lay them out on a fixed viewBox. Bucket density is
 * the caller's problem (the plan's thinning note — the
 * bucket query param does the work, not the chart).
 */

const captionStyle: CSSProperties = {
  fontSize: "var(--boop-font-size-2xs)",
  color: "var(--boop-fg-muted)",
  margin: "var(--boop-spacing-xs) 0 0",
};

export type TimeSeriesPoint = { ts: string; value: number };

export type TimeSeriesChartProps = {
  label: string;
  points: TimeSeriesPoint[];
  /** "line" strokes the series; "area" fills under it. */
  variant?: "line" | "area";
  /** Value axis formatter (defaults to the raw number). */
  formatValue?: (v: number) => string;
};

/** TimeSeriesChart renders one series over time (line or area). */
export function TimeSeriesChart({
  label,
  points,
  variant = "area",
  formatValue,
}: TimeSeriesChartProps): ReactNode {
  if (points.length === 0) {
    return <p style={captionStyle}>{label}: no data in range</p>;
  }
  const W = 320;
  const H = 120;
  const PAD = 4;
  const values = points.map((p) => p.value);
  const max = Math.max(...values, 0);
  const span = max || 1;
  const step = points.length > 1 ? (W - PAD * 2) / (points.length - 1) : 0;
  const coords = points.map((p, i) => {
    const x = PAD + i * step;
    const y = H - PAD - (p.value / span) * (H - PAD * 2);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const line = coords.join(" ");
  const area = `${PAD},${H - PAD} ${line} ${(PAD + (points.length - 1) * step).toFixed(2)},${H - PAD}`;
  const first = points[0].ts;
  const last = points[points.length - 1].ts;
  const fmt = formatValue ?? ((v: number) => String(v));
  return (
    <figure style={{ margin: 0 }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: "100%", height: "auto", display: "block" }}
        role="img"
        aria-label={label}
      >
        {variant === "area" ? (
          <polygon
            points={area}
            fill="var(--boop-accent)"
            opacity={0.18}
          />
        ) : null}
        <polyline
          points={line}
          fill="none"
          stroke="var(--boop-accent)"
          strokeWidth={1.5}
        />
      </svg>
      <figcaption style={captionStyle}>
        {label} — max {fmt(max)} · {first.slice(0, 10)} → {last.slice(0, 10)}
      </figcaption>
    </figure>
  );
}

export type BarSeriesEntry = { label: string; value: number };

export type BarSeriesChartProps = {
  label: string;
  entries: BarSeriesEntry[];
  formatValue?: (v: number) => string;
};

/** BarSeriesChart renders one horizontal bar per dimension bucket. */
export function BarSeriesChart({
  label,
  entries,
  formatValue,
}: BarSeriesChartProps): ReactNode {
  if (entries.length === 0) {
    return <p style={captionStyle}>{label}: no data in range</p>;
  }
  const max = Math.max(...entries.map((e) => e.value), 0);
  const span = max || 1;
  const fmt = formatValue ?? ((v: number) => String(v));
  return (
    <figure style={{ margin: 0 }}>
      <div data-boop-scroll-x="" className="overflow-x-auto">
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <tbody>
            {entries.map((e) => (
              <tr key={e.label}>
                <td
                  title={e.label}
                  style={{
                    fontSize: "var(--boop-font-size-2xs)",
                    padding: "0.15rem 0.5rem 0.15rem 0",
                    whiteSpace: "nowrap",
                    maxWidth: 160,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    color: "var(--boop-fg-muted)",
                  }}
                >
                  {e.label}
                </td>
                <td style={{ width: "100%" }}>
                  <div
                    style={{
                      height: 10,
                      borderRadius: "var(--boop-radius-sm)",
                      background: "var(--boop-gradient-bar)",
                      opacity: 0.85,
                      width: `${Math.max((e.value / span) * 100, 1)}%`,
                    }}
                    title={`${e.label}: ${fmt(e.value)}`}
                  />
                </td>
                <td
                  style={{
                    fontSize: "var(--boop-font-size-2xs)",
                    paddingLeft: "var(--boop-spacing-sm)",
                    textAlign: "right",
                    color: "var(--boop-fg-soft)",
                  }}
                >
                  {fmt(e.value)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <figcaption style={captionStyle}>
        {label} — max {fmt(max)}
      </figcaption>
    </figure>
  );
}
