import { notFound } from "next/navigation";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { fmtUSD } from "@/lib/client-api";
import { SpendingBar, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantKpi, TenantSummary } from "@boop/api-client/tenant";

/**
 * BOOP-285c / D5: the billing view. Plan card from
 * getTenantSummary (plan + PlanLimits), usage progress from
 * getTenantKPIs (cost vs budget, reviews today vs daily
 * limit). Invoices are an empty-state placeholder (Stripe
 * is a stub per BOOP-260).
 */

function Meter({ ratio, warn = 0.8 }: { ratio: number; warn?: number }) {
  const color =
    ratio >= 1
      ? "var(--boop-blocking)"
      : ratio >= warn
        ? "var(--boop-followup)"
        : "var(--boop-optional)";
  return <SpendingBar value={ratio} color={color} height={8} />;
}

export default async function TenantBillingPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeURIComponent(params.slug);
  let summary: TenantSummary;
  let kpis: TenantKpi;
  try {
    [summary, kpis] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const costRatio =
    kpis.monthly_budget_usd > 0 ? kpis.cost_this_month / kpis.monthly_budget_usd : 0;
  const dailyRatio =
    kpis.daily_review_limit > 0 ? kpis.reviews_today / kpis.daily_review_limit : 0;

  return (
    <div
      style={{
        padding: "var(--boop-spacing-xl) var(--boop-spacing-2xl)",
        maxWidth: 980,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title={`Plan: ${summary.plan}`}
            subtitle="Limits and quotas for this tenant"
          />
        }
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          <div>
            <div
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-2xs)",
              }}
            >
              Priority class
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {summary.plan_limits.priority_class}
            </strong>
          </div>
          <div>
            <div
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-2xs)",
              }}
            >
              Storage quota
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {summary.plan_limits.storage_quota_gb} GB
            </strong>
          </div>
          <div>
            <div
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-2xs)",
              }}
            >
              Daily review limit
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {summary.plan_limits.daily_review_limit}
            </strong>
          </div>
          <div>
            <div
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-2xs)",
              }}
            >
              Monthly review limit
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {summary.plan_limits.monthly_review_limit}
            </strong>
          </div>
        </div>
        {summary.paused ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: "var(--boop-spacing-md) 0 0",
            }}
          >
            This tenant is paused.
          </p>
        ) : null}
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Usage this month"
            subtitle={`${kpis.active_members} active members`}
          />
        }
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--boop-spacing-md)",
          }}
        >
          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
                marginBottom: 6,
              }}
            >
              <span>Spend</span>
              <span>
                {fmtUSD(kpis.cost_this_month)}
                {kpis.monthly_budget_usd > 0
                  ? ` / ${fmtUSD(kpis.monthly_budget_usd)}`
                  : ""}
              </span>
            </div>
            <Meter ratio={costRatio} />
          </div>
          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
                marginBottom: 6,
              }}
            >
              <span>Reviews today</span>
              <span>
                {kpis.reviews_today} / {kpis.daily_review_limit}
              </span>
            </div>
            <Meter ratio={dailyRatio} />
          </div>
        </div>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Invoices"
            subtitle="Stripe integration is stubbed"
          />
        }
      >
        <p
          style={{
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          No invoices yet — payment integration is on the platform
          roadmap (the Stripe surface is stubbed until the billing
          follow-up lands).
        </p>
      </Surface>
    </div>
  );
}
