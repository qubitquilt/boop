"use client";

import type { ReactNode } from "react";

import type { AdminRunsResponse } from "@boop/api-client/admin";

/**
 * The runs KPI strip.
 *
 * Four numbers, all derived from the rows the page already fetched —
 * nothing here is a second request and nothing here is a made-up
 * figure. The window is the filter's window, so every number moves
 * with the filters above it.
 */

type Run = AdminRunsResponse["runs"][number];

export type RunsKpisProps = {
  runs: Run[];
  /** The page's fetch limit — what "total" means when the list is cut. */
  limit: number;
};

function sum(runs: Run[], pick: (r: Run) => number | undefined): number {
  let total = 0;
  for (const run of runs) {
    const v = pick(run);
    if (typeof v === "number" && Number.isFinite(v)) total += v;
  }
  return total;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

type Kpi = {
  label: string;
  value: string;
  caption?: string;
  tone?: "default" | "good" | "bad";
  icon: ReactNode;
};

export function RunsKpis({ runs, limit }: RunsKpisProps) {
  const succeeded = runs.filter((r) => r.status === "succeeded").length;
  const failed = runs.filter((r) => r.status === "failed").length;
  const passRate = runs.length > 0 ? (succeeded / runs.length) * 100 : 0;

  const kpis: Kpi[] = [
    {
      label: "Filtered runs",
      value: String(runs.length),
      caption: `of ${limit} fetched`,
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M6 3v12M18 9v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ),
    },
    {
      label: "Pass rate",
      value: `${passRate.toFixed(1)}%`,
      caption: `${succeeded} succeeded`,
      tone: "good",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="m5 12 4 4L19 6"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ),
    },
    {
      label: "Tokens processed",
      value: tokens(sum(runs, (r) => r.telemetry?.input_tokens)),
      caption: "context tokens in",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ),
    },
    {
      label: "Window spend",
      value: `$${sum(runs, (r) => r.telemetry?.cost_usd).toFixed(4)}`,
      caption: failed > 0 ? `${failed} failed` : "no failures",
      tone: failed > 0 ? "bad" : "default",
      icon: (
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect
            x="2"
            y="5"
            width="20"
            height="14"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.8"
          />
          <path d="M2 10h20" stroke="currentColor" strokeWidth="1.8" />
        </svg>
      ),
    },
  ];

  return (
    <div
      data-testid="runs-kpis"
      className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4"
    >
      {kpis.map((kpi) => (
        <div
          key={kpi.label}
          className="flex items-center justify-between rounded-2xl border border-border bg-card p-4"
        >
          <div>
            <div className="text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-muted-foreground">
              {kpi.label}
            </div>
            <div
              className={
                kpi.tone === "good"
                  ? "mt-0.5 font-code text-2xl font-bold text-tier-optional"
                  : kpi.tone === "bad"
                    ? "mt-0.5 font-code text-2xl font-bold text-tier-blocking"
                    : "mt-0.5 font-code text-2xl font-bold text-foreground"
              }
            >
              {kpi.value}
            </div>
            {kpi.caption ? (
              <div className="text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
                {kpi.caption}
              </div>
            ) : null}
          </div>
          <div
            className={
              kpi.tone === "good"
                ? "grid h-10 w-10 place-items-center rounded-xl border border-tier-optional-border bg-tier-optional-bg text-tier-optional"
                : kpi.tone === "bad"
                  ? "grid h-10 w-10 place-items-center rounded-xl border border-tier-blocking-border bg-tier-blocking-bg text-tier-blocking"
                  : "grid h-10 w-10 place-items-center rounded-xl border border-primary/30 bg-primary/15 text-primary"
            }
          >
            {kpi.icon}
          </div>
        </div>
      ))}
    </div>
  );
}
