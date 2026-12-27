"use client";

import Link from "next/link";
import { DataTable, SpendingBar, budgetUsage } from "@boop/ui";
import type { components } from "@boop/api-client";

type Row = components["schemas"]["BillingRow"];

function spendBar(row: Row) {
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
    <div className="flex min-w-30 items-center justify-end gap-1.5">
      <span className="font-mono text-xs text-muted-foreground tabular-nums">
        ${(row.spend_this_month_usd ?? 0).toFixed(2)}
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

export function BillingTable({ rows }: { rows: Row[] }) {
  return (
    <DataTable<Row>
      columns={[
        {
          key: "display_name",
          header: "Tenant",
          value: (r) => r.display_name,
          render: (r) => (
            <Link
              href={`/tenants/${encodeURIComponent(r.tenant_id)}`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              {r.display_name}
            </Link>
          ),
        },
        { key: "plan_display_name", header: "Plan" },
        {
          key: "monthly_price_usd",
          header: "Price",
          align: "right",
          value: (r) => r.monthly_price_usd,
          render: (r) => `$${r.monthly_price_usd}`,
        },
        { key: "paused", header: "Paused", value: (r) => (r.paused ? "yes" : "no") },
        {
          key: "reviews_today",
          header: "Reviews today",
          value: (r) => r.reviews_today,
        },
        { key: "monthly_review_limit", header: "Monthly limit", align: "right" },
        {
          key: "spend_this_month_usd",
          header: "Spend vs budget",
          align: "right",
          render: spendBar,
        },
        {
          key: "stripe_customer_id",
          header: "Stripe",
          render: (r) =>
            r.stripe_customer_id ? (
              <a
                href={`https://dashboard.stripe.com/customers/${encodeURIComponent(r.stripe_customer_id)}`}
                target="_blank"
                rel="noreferrer"
                className="text-primary underline-offset-4 hover:underline"
              >
                {r.stripe_status || r.stripe_customer_id}
              </a>
            ) : (
              <span className="text-muted-foreground">—</span>
            ),
        },
      ]}
      rows={rows}
      rowKey={(r) => r.tenant_id}
      emptyLabel="No billing rows."
      csvFilename="billing.csv"
    />
  );
}
