import type { CSSProperties, ReactNode } from "react";

export type KpiCardProps = {
  label: string;
  value: string | number;
  delta?: { pct: number; direction: "up" | "down" | "flat"; caption?: string };
  /** Sparkline series, oldest → newest. */
  series?: number[];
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

function DeltaArrow({ direction }: { direction: "up" | "down" | "flat" }) {
  const glyph = direction === "up" ? "↑" : direction === "down" ? "↓" : "→";
  return <span title={direction}>{glyph}</span>;
}

export function KpiCard({
  label,
  value,
  delta,
  series,
  accent = "default",
}: KpiCardProps): ReactNode {
  const card: CSSProperties = {
    border: "1px solid var(--boop-color-border)",
    borderRadius: "var(--boop-radius)",
    padding: "var(--boop-spacing-md)",
    display: "inline-flex",
    flexDirection: "column",
    gap: "var(--boop-spacing-xs)",
    minWidth: 160,
    background: "var(--boop-color-bg)",
  };
  const val: CSSProperties = {
    fontSize: "var(--boop-font-size-lg)",
    fontWeight: 600,
  };
  if (accents[accent]) {
    val.color = accents[accent];
  }
  return (
    <div style={card} data-testid="kpi-card">
      <span
        style={{
          color: "var(--boop-color-muted)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {label}
      </span>
      <span style={val}>{value}</span>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--boop-spacing-sm)",
          color: "var(--boop-color-muted)",
        }}
      >
        {series ? <Sparkline series={series} /> : null}
        {delta ? (
          <span style={{ fontSize: "var(--boop-font-size-sm)" }}>
            <DeltaArrow direction={delta.direction} /> {delta.pct}%
            {delta.caption ? ` ${delta.caption}` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}
