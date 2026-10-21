// BOOP-44 D4/D5: minimal SVG chart primitives. No chart
// library exists in the workspace (KpiCard's sparkline is
// the only prior art), so the metrics page renders bars
// + an error overlay with the same inline-SVG approach.
// Pure render — usable from server and client components.

import type { components } from "@boop/api-client";

type SeriesPoint = components["schemas"]["TimeSeriesPoint"];

const axisColor = "var(--boop-border)";
const barColor = "var(--boop-fg)";
const errorColor = "var(--boop-accent-bad)";

/** Bar-per-bucket runs chart with an error overlay (the red ticks). */
export function SeriesChart({
  points,
  height = 160,
  overlayErrors = false,
}: {
  points: SeriesPoint[];
  height?: number;
  overlayErrors?: boolean;
}) {
  if (points.length === 0) {
    return <p style={{ color: "var(--boop-fg-muted)" }}>No data in this window.</p>;
  }
  const width = 640;
  const pad = { top: 8, bottom: 18, left: 30, right: 8 };
  const maxRuns = Math.max(1, ...points.map((p) => p.runs));
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const bw = innerW / points.length;
  const bars = points.map((p, i) => {
    const h = (p.runs / maxRuns) * innerH;
    const eh = overlayErrors ? (p.errors / maxRuns) * innerH : 0;
    return { x: pad.left + i * bw, y: pad.top + innerH - h, h, eh, ts: p.ts, runs: p.runs, errors: p.errors };
  });
  const labelEvery = Math.ceil(points.length / 8);
  return (
    <svg width="100%" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="runs per bucket">
      <line x1={pad.left} y1={pad.top + innerH} x2={width - pad.right} y2={pad.top + innerH} stroke={axisColor} />
      {bars.map((b, i) => (
        <g key={b.ts}>
          <rect x={b.x + 1} y={b.y} width={Math.max(1, bw - 2)} height={b.h} fill={barColor} opacity={0.85}>
            <title>{`${b.ts}: ${b.runs} runs${overlayErrors ? `, ${b.errors} errors` : ""}`}</title>
          </rect>
          {overlayErrors && b.eh > 0 ? (
            <rect
              x={b.x + 1}
              y={pad.top + innerH - Math.min(b.eh, b.h)}
              width={Math.max(1, bw - 2)}
              height={Math.min(b.eh, b.h)}
              fill={errorColor}
              opacity={0.8}
            >
              <title>{`${b.ts}: ${b.errors} errors`}</title>
            </rect>
          ) : null}
          {i % labelEvery === 0 ? (
            <text x={b.x + bw / 2} y={height - 4} fontSize={9} textAnchor="middle" fill="var(--boop-fg-muted)">
              {b.ts.slice(5, 10)}
            </text>
          ) : null}
        </g>
      ))}
    </svg>
  );
}

/** Horizontal proportion bars for the model mix / leaderboards. */
export function MixBars({
  rows,
  unit = "runs",
}: {
  rows: { label: string; value: number; caption?: string }[];
  unit?: string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {rows.map((r) => (
        <div key={r.label} style={{ display: "grid", gridTemplateColumns: "minmax(80px, 220px) 1fr auto", gap: 8, alignItems: "center" }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.label}</span>
          <div style={{ position: "relative", background: "var(--boop-border)", height: 10, borderRadius: "var(--boop-radius-sm)" }}>
            <div style={{ position: "absolute", inset: 0, width: `${(r.value / max) * 100}%`, background: barColor, opacity: 0.8, borderRadius: "var(--boop-radius-sm)" }} />
          </div>
          <span style={{ color: "var(--boop-fg-muted)", fontVariantNumeric: "tabular-nums" }}>
            {r.value} {unit}{r.caption ? ` · ${r.caption}` : ""}
          </span>
        </div>
      ))}
      {rows.length === 0 ? <p style={{ color: "var(--boop-fg-muted)" }}>No data.</p> : null}
    </div>
  );
}

/** The error-budget bar + caption (D4). */
export function BudgetBar({
  pct,
  caption,
  testId = "budget",
}: {
  pct: number;
  caption?: string;
  testId?: string;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const color = clamped <= 25 ? "var(--boop-accent-bad)" : clamped <= 50 ? "var(--boop-accent-warn)" : "var(--boop-accent-good)";
  return (
    <div>
      <div style={{ position: "relative", background: "var(--boop-border)", height: 12, borderRadius: "var(--boop-radius-sm)", maxWidth: 420 }}>
        <div style={{ position: "absolute", inset: 0, width: `${clamped}%`, background: color, borderRadius: "var(--boop-radius-sm)" }} />
      </div>
      <p data-testid={`${testId}-caption`} style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)" }}>
        {caption ?? `${clamped.toFixed(0)}% of the 95%-success error budget remains`}
      </p>
    </div>
  );
}
