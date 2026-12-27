"use client";

import type { TenantSummary } from "@boop/api-client/admin-tenant";
import type { components } from "@boop/api-client";
import {
  Alert,
  AlertDescription,
  Skeleton,
  SpendingBar,
  Surface,
  SurfaceHeaderTitle,
  budgetUsage,
} from "@boop/ui";
import { useApiData } from "../../../lib/use-api-data";

type BillingResponse = components["schemas"]["BillingResponse"];
type BillingRow = components["schemas"]["BillingRow"];

function SpendVsBudget({ row }: { row: BillingRow }) {
  const spend = row.spend_this_month_usd ?? 0;
  const budget = row.monthly_budget_usd ?? 0;
  const usage = budgetUsage(spend, budget);
  if (usage.state === "no-budget") {
    return <span className="text-xs text-muted-foreground">no budget</span>;
  }
  const color =
    usage.state === "over"
      ? "var(--boop-accent-bad)"
      : usage.state === "warning"
        ? "var(--boop-accent-warn)"
        : "var(--boop-accent-good)";
  return (
    <div className="flex min-w-40 items-center gap-2">
      <span className="whitespace-nowrap font-mono text-xs text-muted-foreground tabular-nums">
        ${spend.toFixed(2)} / ${budget.toFixed(2)}
      </span>
      <span className="w-24">
        <SpendingBar
          value={usage.ratio ?? 0}
          color={color}
          height={6}
          trackColor="var(--boop-border)"
        />
      </span>
    </div>
  );
}

export function BillingTab({
  tenantId,
  summary,
}: {
  tenantId: string;
  summary: TenantSummary | null;
}) {
  const billing = useApiData<BillingResponse>("/api/admin/billing");
  const row = billing.data?.tenants?.find((r) => r.tenant_id === tenantId) ?? null;
  if (billing.error) {
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{billing.error}</AlertDescription>
      </Alert>
    );
  }
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Billing"
          subtitle="Plan, monthly price, and Stripe link-outs"
        />
      }
    >
      {!billing.data ? (
        <Skeleton className="h-44 w-full" />
      ) : (
        <>
          <div className="grid grid-cols-[minmax(8rem,0.7fr)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
            <span className="text-muted-foreground">Plan</span>
            <span className="text-foreground">
              {row ? row.plan_display_name : summary?.plan ?? "—"}
            </span>
            <span className="text-muted-foreground">Monthly price</span>
            <span className="text-foreground">
              {row ? `$${row.monthly_price_usd}` : "—"}
            </span>
            <span className="text-muted-foreground">Reviews today</span>
            <span className="text-foreground">
              {row ? row.reviews_today : "—"}
            </span>
            <span className="text-muted-foreground">Monthly limit</span>
            <span className="text-foreground">
              {row
                ? row.monthly_review_limit
                : summary?.plan_limits?.monthly_review_limit ?? "—"}
            </span>
            <span className="text-muted-foreground">Spend vs budget</span>
            <span>{row ? <SpendVsBudget row={row} /> : "—"}</span>
            <span className="text-muted-foreground">Stripe customer</span>
            <span className="text-foreground">
              {row?.stripe_customer_id ? (
                <a
                  href={`https://dashboard.stripe.com/customers/${encodeURIComponent(row.stripe_customer_id)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-link underline-offset-4 hover:underline"
                >
                  {row.stripe_customer_id}
                </a>
              ) : (
                "—"
              )}
            </span>
            <span className="text-muted-foreground">Stripe subscription</span>
            <span className="text-foreground">
              {row?.stripe_subscription_id ? (
                <>
                  <code className="font-mono text-muted-foreground">
                    {row.stripe_subscription_id}
                  </code>
                  {row.stripe_status ? ` (${row.stripe_status})` : ""}
                </>
              ) : (
                "—"
              )}
            </span>
          </div>
          <p className="mt-6 text-xs text-muted-foreground">
            Stripe link-outs open the customer record in Stripe Dashboard when linked.
          </p>
        </>
      )}
    </Surface>
  );
}
