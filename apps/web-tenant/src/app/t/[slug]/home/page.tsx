import Link from "next/link";
import { notFound } from "next/navigation";
import { KpiCard, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";

// BOOP-379: the grid declares its columns once; the header row
// and every row template share the same constant.
const HOME_RECENT_GRID: string = "1.5fr 110px 1fr 100px 1.2fr";

import type {
  TenantConfig,
  TenantKpi,
  TenantRunsResponse,
  TenantSummary,
} from "@boop/api-client/tenant";

/**
 * BOOP-280c / D5: the tenant home. Three parallel server
 * fetches — config (persona display for the header), KPIs
 * (four cards), and the recent runs feed.
 */

function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

export default async function TenantHome(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeURIComponent(params.slug);
  let summary, config, kpis, runs;
  try {
    [summary, config, kpis, runs] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantConfig>(`/api/tenants/${encodeURIComponent(slug)}/config`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantRunsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/runs?limit=10`,
      ),
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const personaName =
    config.persona && typeof config.persona === "object" && !Array.isArray(config.persona)
      ? String((config.persona as Record<string, unknown>)["name"] ?? "")
      : "";
  const budget =
    kpis.monthly_budget_usd > 0
      ? ` / ${fmtUSD(kpis.monthly_budget_usd)} budget`
      : "";

  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      <header>
        <h1
          style={{
            margin: 0,
            color: "var(--boop-fg-strong)",
            fontSize: "var(--boop-font-size-2xl)",
            fontWeight: 570,
            letterSpacing: "-0.025em",
          }}
        >
          {personaName ? personaName : summary.display_name}
        </h1>
        {personaName ? (
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "5px 0 0",
            }}
          >
            {summary.display_name}
          </p>
        ) : null}
      </header>

      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: 10,
        }}
        aria-label="Key metrics"
      >
        <KpiCard
          label="Reviews today"
          value={kpis.reviews_today}
          delta={{
            pct: 0,
            direction: "flat",
            caption: `limit ${kpis.daily_review_limit}`,
          }}
          accent={
            kpis.daily_review_limit > 0 &&
            kpis.reviews_today >= kpis.daily_review_limit
              ? "bad"
              : "default"
          }
        />
        <KpiCard
          label="Success rate"
          value={`${Math.round(kpis.success_rate * 100)}%`}
          accent={
            kpis.success_rate >= 0.95
              ? "good"
              : kpis.success_rate >= 0.85
                ? "warn"
                : "bad"
          }
        />
        <KpiCard
          label="Cost this month"
          value={fmtUSD(kpis.cost_this_month)}
          delta={{ pct: 0, direction: "flat", caption: budget }}
        />
        <KpiCard
          label="Active members"
          value={kpis.active_members}
        />
      </section>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Recent runs"
            subtitle="The last 10 review jobs"
          />
        }
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: HOME_RECENT_GRID,
            gap: "var(--boop-spacing-md)",
            padding: "10px 14px",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
            borderBottom: "1px solid var(--boop-border)",
          }}
        >
          <span>PR</span>
          <span>Status</span>
          <span>Model</span>
          <span>Cost</span>
          <span>Started</span>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          {runs.runs.map((run) => (
            <div
              key={run.id}
              style={{
                display: "grid",
                gridTemplateColumns: HOME_RECENT_GRID,
                alignItems: "center",
                gap: "var(--boop-spacing-md)",
                padding: "10px 14px",
                borderBottom: "1px solid var(--boop-border-soft)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
              }}
            >
              <Link
                href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(run.id)}`}
                style={{ color: "var(--boop-fg)", textDecoration: "none" }}
              >
                {run.owner}/{run.repo}#{run.pr_number}
              </Link>
              <span>
                <RunStatusBadge status={run.status} />
              </span>
              <span
                style={{
                  color: "var(--boop-fg-soft)",
                  fontFamily:
                    "var(--boop-font-mono, ui-monospace, monospace)",
                  fontSize: "var(--boop-font-size-2xs)",
                }}
              >
                {run.model || "—"}
              </span>
              <span>{fmtUSD(run.cost_usd)}</span>
              <span>{new Date(run.started_at).toLocaleString()}</span>
            </div>
          ))}
          {runs.runs.length === 0 ? (
            <div
              style={{
                padding: "var(--boop-spacing-xl)",
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-sm)",
                textAlign: "center",
              }}
            >
              No runs yet — open a PR with the BoopPr GitHub App
              installed, or trigger one from the{" "}
              <Link
                href={`/t/${encodeURIComponent(slug)}/prs`}
                style={{ color: "var(--boop-accent-on-soft)" }}
              >
                PRs feed
              </Link>
              .
            </div>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}
