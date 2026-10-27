import Link from "next/link";
import { notFound } from "next/navigation";
import { Bleed, KpiCard, PageContainer, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { fmtDuration, runDurationMs } from "@/lib/client-api";


// Static page title. The page renders as "Home" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Home" };

// BOOP-128: the grid declares its columns once; the header row
// and every row template share the same constant.
const HOME_RECENT_GRID: string = "1.5fr 110px 100px 100px 1.2fr";

import type {
  TenantConfig,
  TenantKpi,
  TenantRunsResponse,
  TenantSummary,
} from "@boop/api-client/tenant";

/**
 * BOOP-37 / D5: the tenant home. Three parallel server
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
  // The displayed percentage rounds, but it is capped at 99 until the
// ratio actually reaches the cap: 99.6% spend must not read "100% of
// budget" while the cap is intact. The over-budget tone is decided from
// the unrounded ratio with the same strict boundary the platform
// overview uses, so the two cannot disagree at the last tenth of a
// percent.
const budgetRatio =
    kpis.monthly_budget_usd > 0
      ? kpis.cost_this_month / kpis.monthly_budget_usd
      : null;
  const budgetPct =
    budgetRatio == null
      ? null
      : budgetRatio >= 1
        ? Math.round(budgetRatio * 100)
        : Math.min(99, Math.round(budgetRatio * 100));
  const overBudget = budgetRatio != null && budgetRatio > 1;

  return (
    <PageContainer gap="gap-6">
      <header>
        {/* The topbar's page title ("Home") is the page's h1; the
            workspace entity renders under it as an h2. */}
        <h2
          style={{
            margin: 0,
            color: "var(--boop-fg-strong)",
            fontSize: "var(--boop-font-size-2xl)",
            fontWeight: 570,
            letterSpacing: "-0.025em",
          }}
        >
          {personaName ? personaName : summary.display_name}
        </h2>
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
        />
        <KpiCard
          label="Cost this month"
          value={fmtUSD(kpis.cost_this_month)}
          delta={
            budgetPct != null
              ? // The percentage is the real spend against the cap —
                // past 100 is the point, so it is not clamped like the
                // progress bars are. At or over the cap the value
                // itself turns blocking instead of rendering neutral.
                {
                  pct: budgetPct,
                  direction: "flat",
                  caption: `of ${fmtUSD(kpis.monthly_budget_usd)} budget`,
                }
              : undefined
          }
          accent={overBudget ? "bad" : "default"}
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
        <Bleed>
        <div data-testid="home-recent-runs">
        <div
          style={{
            display: "grid",
            gridTemplateColumns: HOME_RECENT_GRID,
            gap: "var(--boop-spacing-md)",
            padding: "10px var(--boop-surface-inset)",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-2xs)",
            textTransform: "uppercase",
            letterSpacing: "0.06em",
            borderBottom: "1px solid var(--boop-border)",
          }}
        >
          <span>PR</span>
          <span>Status</span>
          <span>Cost</span>
          <span>Duration</span>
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
                padding: "10px var(--boop-surface-inset)",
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
              <span>{fmtUSD(run.cost_usd)}</span>
              <span>
                {runDurationMs(run) != null ? (
                  fmtDuration(runDurationMs(run)!)
                ) : (
                  <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
                )}
              </span>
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
        </div>
        </Bleed>
      </Surface>
    </PageContainer>
  );
}
