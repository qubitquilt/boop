"use client";

import { DataTable } from "@boop/ui";
import type { components } from "@boop/api-client";

// BOOP-287d: the billing table. This is where a cost-shaped
// surface finally earns its keep — but the columns are
// plan-shaped (D7), so the shared DataTable + bars covers
// it; CostTable stays for run-level cost data.

type Row = components["schemas"]["BillingRow"];

function spendBar(row: Row) {
  const spend = row.spend_this_month_usd ?? 0;
  const budget = row.monthly_budget_usd ?? 0;
  if (budget <= 0) return <span style={{ color: "var(--boop-color-muted)" }}>no budget</span>;
  const pct = Math.min(100, Math.round((spend / budget) * 100));
  const color = pct >= 100 ? "var(--boop-accent-bad)" : pct >= 80 ? "var(--boop-accent-warn)" : "var(--boop-accent-good)";
  return (
    <div style={{ position: "relative", background: "var(--boop-color-border)", height: 10, borderRadius: 5, minWidth: 120 }}>
      <div style={{ position: "absolute", inset: 0, width: `${pct}%`, background: color, borderRadius: 5 }} />
      <span style={{ position: "absolute", inset: 0, fontSize: 9, textAlign: "center", lineHeight: "10px" }}>{pct}%</span>
    </div>
  );
}

export function BillingTable({ rows }: { rows: Row[] }) {
  return (
    <DataTable<Row>
      columns={[
        { key: "display_name", header: "Tenant" },
        { key: "plan_display_name", header: "Plan" },
        { key: "monthly_price_usd", header: "Price", align: "right", value: (r) => `$${r.monthly_price_usd}` },
        { key: "paused", header: "Paused", value: (r) => (r.paused ? "yes" : "no") },
        {
          key: "reviews_today",
          header: "Today / limit",
          value: (r) => `${r.reviews_today} / ${r.daily_review_limit}`,
        },
        {
          key: "monthly_review_limit",
          header: "Monthly limit",
          align: "right",
        },
        { key: "spend_this_month_usd", header: "Spend vs budget", align: "right", value: (r) => `$${(r.spend_this_month_usd ?? 0).toFixed(2)}`, render: spendBar },
        {
          key: "stripe_customer_id",
          header: "Stripe",
          value: (r) => r.stripe_customer_id || "—",
          render: (r) =>
            r.stripe_customer_id ? (
              <a
                href={`https://dashboard.stripe.com/customers/${encodeURIComponent(r.stripe_customer_id)}`}
                target="_blank"
                rel="noreferrer"
              >
                {r.stripe_status || r.stripe_customer_id}
              </a>
            ) : (
              "—"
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
