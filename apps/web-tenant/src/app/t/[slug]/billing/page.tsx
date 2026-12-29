import Link from "next/link";
import { notFound } from "next/navigation";
import { serverGet, ServerApiError } from "@/lib/server-api";
import { budgetAlertThreshold } from "@/lib/budget";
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
import type {
  TenantConfig,
  TenantKpi,
  TenantSummary,
} from "@boop/api-client/tenant";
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
  return (
    <SpendingBar
      value={usage.ratio ?? 0}
      color={color}
      height={8}
      ariaLabel="Monthly budget usage"
    />
  );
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
      serverGet<TenantConfig>(
        `/api/tenants/${encodeURIComponent(slug)}/config`,
      ),
    ]);
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    )
      notFound();
    throw err;
  }

  const costUsage = budgetUsage(
    kpis.cost_this_month,
    kpis.monthly_budget_usd,
    budgetAlertThreshold(config),
  );

  return (
    <PageContainer gap="gap-4" maxWidth={1180}>
      <Surface
        header={
          <SurfaceHeaderTitle
            title={`Plan: ${titleCase(summary.plan)}`}
            subtitle="Limits and quotas for this workspace"
          />
        }
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <div className="text-xs text-muted-foreground">Priority</div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {priorityLabel(summary.plan_limits.priority_class)}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Storage quota</div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {summary.plan_limits.storage_quota_gb} GB
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">
              Monthly review limit
            </div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {summary.plan_limits.monthly_review_limit}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Price</div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {(summary.plan_limits.monthly_price_usd ?? 0) > 0
                ? `${fmtUSD(summary.plan_limits.monthly_price_usd ?? 0)}/mo`
                : summary.plan === "free"
                  ? "Free"
                  : "Custom"}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Token billing</div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {summary.plan_limits.billing_mode === "byok"
                ? "Bring your own key"
                : "Platform tokens"}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">
              Platform token allowance
            </div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {(summary.plan_limits.platform_token_budget_usd ?? 0) > 0
                ? `${fmtUSD(summary.plan_limits.platform_token_budget_usd ?? 0)}/mo`
                : summary.plan_limits.billing_mode === "byok"
                  ? "Your own key"
                  : "Per contract"}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">Review depth</div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {titleCase(summary.plan_limits.max_review_depth ?? "") || "-"}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">
              Concurrent reviews
            </div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {summary.plan_limits.max_concurrent_reviews ?? "-"}
            </strong>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">
              Intelligence retention
            </div>
            <strong className="mt-1 block text-base font-medium text-foreground">
              {(summary.plan_limits.intelligence_retention_days ?? 0) > 0
                ? `${summary.plan_limits.intelligence_retention_days} days`
                : "Per contract"}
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
        actions={
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <Link
              href={`/t/${encodeURIComponent(slug)}/settings/budget`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              Manage budget cap
            </Link>
            <Link
              href={`/t/${encodeURIComponent(slug)}/reports`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              View spend reports
            </Link>
          </div>
        }
      >
        <div className="flex max-w-3xl flex-col gap-4">
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm text-foreground">
              <span>Spend</span>
              <strong className="font-mono font-medium">
                {fmtUSD(kpis.cost_this_month)}
                {kpis.monthly_budget_usd > 0
                  ? ` / ${fmtUSD(kpis.monthly_budget_usd)}`
                  : ""}
              </strong>
            </div>
            <Meter usage={costUsage} />
          </div>
          <div className="flex items-center justify-between border-t border-border pt-3 text-sm">
            <span className="text-muted-foreground">Reviews today</span>
            <strong className="font-mono text-foreground">
              {kpis.reviews_today}
            </strong>
          </div>
        </div>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Invoices"
            subtitle="Invoices are not available yet"
          />
        }
      >
        <EmptyState
          title="No invoices to show."
          description="Invoice history will appear here when billing is enabled. Your current plan and usage are shown above."
        />
      </Surface>
    </PageContainer>
  );
}
