import type { CSSProperties, ReactNode } from "react";

export type KpiCardProps = {
  label: string;
  value: string | number;
  delta?: { pct: number; direction: "up" | "down" | "flat"; caption?: string };
  /** Sparkline series, oldest → newest. */
  series?: number[];
  /** Optional decorative icon (top-right of the card, like the prototype's <Metric>). */
  icon?: ReactNode;
  accent?: "default" | "good" | "warn" | "bad";
};

const accents: Record<
  NonNullable<KpiCardProps["accent"]>,
  string | undefined
> = {
  default: undefined,
  good: "var(--boop-accent-good)",
  warn: "var(--boop-accent-warn)",
  bad: "var(--boop-accent-bad)",
};

function Sparkline({ series }: { series: number[] }) {
  if (series.length < 2) return null;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min || 1;
  const points = series
    .map(
      (v, i) =>
        `${(i / (series.length - 1)) * 64},${24 - ((v - min) / span) * 22 - 1}`,
    )
    .join(" ");
  return (
    <svg
      width={64}
      height={24}
      viewBox="0 0 64 24"
      preserveAspectRatio="none"
      aria-hidden
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
      />
    </svg>
  );
}

/**
 * The metric card surfaces a single labelled number with an optional
 * sparkline + delta caption. It mirrors the prototype's <Metric> —
 * compact, dense, dark.
 */
export function KpiCard({
  label,
  value,
  delta,
  series,
  icon,
  accent = "default",
}: KpiCardProps): ReactNode {
  const card: CSSProperties = {
    minHeight: 116,
    padding: 15,
    border: "1px solid var(--boop-border)",
    borderRadius: "var(--boop-radius-md)",
    background: "var(--boop-gradient-card)",
    display: "flex",
    flexDirection: "column",
    gap: "var(--boop-spacing-sm)",
  };
  const labelStyle: CSSProperties = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    color: "var(--boop-fg-muted)",
    fontSize: "var(--boop-font-size-xs)",
  };
  const val: CSSProperties = {
    color: "var(--boop-fg)",
    fontSize: "var(--boop-font-size-3xl)",
    fontWeight: 540,
    letterSpacing: "-0.03em",
    lineHeight: 1.1,
  };
  if (accents[accent]) {
    val.color = accents[accent];
  }
  const trendStyle: CSSProperties = {
    color:
      delta?.direction === "down"
        ? "var(--boop-fg-muted)"
        : "var(--boop-accent-good)",
    fontSize: "var(--boop-font-size-2xs)",
    marginTop: "var(--boop-spacing-xs)",
  };
  return (
    <div style={card} data-testid="kpi-card">
      <span style={labelStyle}>
        <span>{label}</span>
        {icon ? <span style={{ color: "var(--boop-fg-disabled)" }}>{icon}</span> : null}
      </span>
      <strong style={val} data-testid="kpi-value">{value}</strong>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--boop-spacing-sm)",
          color: "var(--boop-fg-muted)",
        }}
      >
        {series ? <Sparkline series={series} /> : null}
        {delta ? (
          <span style={trendStyle}>
            {delta.direction === "up" ? "↑ " : delta.direction === "down" ? "↓ " : ""}
            {delta.pct}%{delta.caption ? ` ${delta.caption}` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}
