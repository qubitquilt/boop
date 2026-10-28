import { notFound } from "next/navigation";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { fmtUSD } from "@/lib/client-api";
import {
  Alert,
  AlertDescription,
  EmptyState,
  PageContainer,
  SpendingBar,
  Surface,
  SurfaceHeaderTitle,
  budgetUsage,
} from "@boop/ui";
import type { TenantConfig, TenantKpi, TenantSummary } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";


// Static page title. The page renders as "Billing" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Billing" };

/**
 * BOOP-42 / D5: the billing view. Plan card from
 * getTenantSummary (plan + PlanLimits), usage from
 * getTenantKPIs (cost vs budget and reviews today). Invoices
 * are an empty-state placeholder (Stripe
 * is a stub per BOOP-26).
 */

function titleCase(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

// The API carries the scheduler's priority class ("boop-medium"), not a
// tenant-facing plan name. Strip the internal prefix so the page reads
// "Priority: Medium", not a Kubernetes string.
function priorityLabel(value: string): string {
  return titleCase(value.replace(/^boop-/, ""));
}

function Meter({ usage }: { usage: ReturnType<typeof budgetUsage> }) {
  const color =
    usage.state === "over"
      ? "var(--boop-blocking)"
      : usage.state === "warning"
        ? "var(--boop-followup)"
        : "var(--boop-optional)";
  return <SpendingBar value={usage.ratio ?? 0} color={color} height={8} />;
}

export default async function TenantBillingPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  let summary: TenantSummary;
  let kpis: TenantKpi;
  let config: TenantConfig;
  try {
    [summary, kpis, config] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      serverGet<TenantKpi>(`/api/tenants/${encodeURIComponent(slug)}/kpis`),
      serverGet<TenantConfig>(`/api/tenants/${encodeURIComponent(slug)}/config`),
    ]);
  } catch (err) {
    if (err instanceof ServerApiError && (err.status === 404 || err.status === 403))
      notFound();
    throw err;
  }

  const budgetDoc =
    config.budget && typeof config.budget === "object" && !Array.isArray(config.budget)
      ? (config.budget as Record<string, unknown>)
      : {};
  const threshold = budgetDoc["alert_threshold_pct"];
  const alertThresholdPct =
    typeof threshold === "number" && Number.isFinite(threshold) ? threshold : 80;
  const costUsage = budgetUsage(
    kpis.cost_this_month,
    kpis.monthly_budget_usd,
    alertThresholdPct,
  );

  return (
    <PageContainer gap="gap-6" maxWidth={980}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title={`Plan: ${titleCase(summary.plan)}`}
            subtitle="Limits and quotas for this workspace"
          />
        }
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 160px), 1fr))",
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
              Priority
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {priorityLabel(summary.plan_limits.priority_class)}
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
              Monthly review limit
            </div>
            <strong style={{ color: "var(--boop-fg)" }}>
              {summary.plan_limits.monthly_review_limit}
            </strong>
          </div>
        </div>
        {summary.paused ? (
          <Alert variant="destructive" className="mt-4">
            <AlertDescription>This workspace is paused.</AlertDescription>
          </Alert>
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
            <Meter usage={costUsage} />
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
              <span>{kpis.reviews_today}</span>
            </div>
          </div>
        </div>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Invoices"
            subtitle="Your monthly review invoices"
          />
        }
      >
        <EmptyState
          title="No invoices yet."
          description="Invoices appear here after your first paid month. Until then, your plan's usage is shown above."
        />
      </Surface>
    </PageContainer>
  );
}
