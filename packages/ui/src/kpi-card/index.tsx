import type { ReactNode } from "react";

import { cn } from "../lib/utils";

export type KpiCardProps = {
  label: string;
  value: string | number;
  delta?: {
    pct: number;
    direction: "up" | "down" | "flat";
    caption?: string;
    tone?: "default" | "good" | "warn" | "bad";
  };
  /** Sparkline series, oldest → newest. */
  series?: number[];
  /** Optional decorative icon (top-right of the card, like the prototype's <Metric>). */
  icon?: ReactNode;
  accent?: "default" | "good" | "warn" | "bad";
};

const accents: Record<NonNullable<KpiCardProps["accent"]>, string> = {
  default: "text-foreground",
  good: "text-tier-optional",
  warn: "text-tier-followup",
  bad: "text-tier-blocking",
};

const deltaTones: Record<"default" | "good" | "warn" | "bad", string> = {
  default: "text-muted-foreground",
  good: "text-tier-optional",
  warn: "text-tier-followup",
  bad: "text-tier-blocking",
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
 * compact, dense.
 */
export function KpiCard({
  label,
  value,
  delta,
  series,
  icon,
  accent = "default",
}: KpiCardProps): ReactNode {
  return (
    <div
      data-testid="kpi-card"
      className="flex min-h-[116px] flex-col gap-2 rounded-lg border border-border bg-[var(--boop-gradient-card)] p-3.5"
    >
      <span className="flex items-center justify-between text-[length:var(--boop-font-size-xs)] text-muted-foreground">
        <span>{label}</span>
        {icon ? <span className="text-text-disabled">{icon}</span> : null}
      </span>
      <strong
        data-testid="kpi-value"
        className={cn(
          "text-[length:var(--boop-font-size-3xl)] font-semibold leading-[1.1] tracking-[-0.03em]",
          accents[accent],
        )}
      >
        {value}
      </strong>
      <div className="flex items-center gap-2 text-muted-foreground">
        {series ? <Sparkline series={series} /> : null}
        {delta ? (
          <span
            className={cn(
              "mt-0.5 text-[length:var(--boop-font-size-2xs)]",
              deltaTones[delta.tone ?? (delta.direction === "down" ? "default" : "good")],
            )}
          >
            {delta.direction === "up" ? "↑ " : delta.direction === "down" ? "↓ " : ""}
            {delta.pct}%{delta.caption ? ` ${delta.caption}` : ""}
          </span>
        ) : null}
      </div>
    </div>
  );
}
