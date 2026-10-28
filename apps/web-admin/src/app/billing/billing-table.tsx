"use client";

import { DataTable, SpendingBar, budgetUsage } from "@boop/ui";
import type { components } from "@boop/api-client";

// BOOP-44: the billing table. The columns are
// plan-shaped (D7), so the shared DataTable covers the
// row shape; CostTable stays for run-level cost data. The
// spend-vs-budget cell now uses <SpendingBar> instead of
// the hand-rolled relative-positioned div.

type Row = components["schemas"]["BillingRow"];

function spendBar(row: Row) {
  const spend = row.spend_this_month_usd ?? 0;
  const budget = row.monthly_budget_usd ?? 0;
  const usage = budgetUsage(spend, budget);
  if (usage.state === "no-budget") {
    return (
      <span
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
        }}
      >
        no budget
      </span>
    );
  }
  const color =
    usage.state === "over"
      ? "var(--boop-accent-bad)"
      : usage.state === "warning"
        ? "var(--boop-accent-warn)"
        : "var(--boop-accent-good)";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        minWidth: 120,
        justifyContent: "flex-end",
      }}
    >
      <span
        style={{
          color: "var(--boop-fg-muted)",
          fontSize: "var(--boop-font-size-2xs)",
          fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
        }}
      >
        ${(row.spend_this_month_usd ?? 0).toFixed(2)}
      </span>
      <span style={{ width: 100 }}>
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
        { key: "display_name", header: "Tenant" },
        { key: "plan_display_name", header: "Plan" },
        {
          key: "monthly_price_usd",
          header: "Price",
          align: "right",
          value: (r) => `$${r.monthly_price_usd}`,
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
                style={{ color: "var(--boop-accent-on-soft)" }}
              >
                {r.stripe_status || r.stripe_customer_id}
              </a>
            ) : (
              <span style={{ color: "var(--boop-fg-faint)" }}>—</span>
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
