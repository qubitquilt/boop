"use client";

import type { TenantSummary } from "@boop/api-client/admin-tenant";
import type { components } from "@boop/api-client";
import { useApiData, errorText, mutedText } from "../../../lib/use-api-data";

// BOOP-286c: the billing tab. The per-tenant row comes from
// the platform billing endpoint (BOOP-275e) filtered to this
// tenant; the plan-limits block rides the summary. The
// Stripe columns render the stubs (link-outs appear when
// the ids become non-empty).

type BillingResponse = components["schemas"]["BillingResponse"];
type BillingRow = components["schemas"]["BillingRow"];

function spendBar(row: BillingRow) {
  const spend = row.spend_this_month_usd ?? 0;
  const budget = row.monthly_budget_usd ?? 0;
  if (budget <= 0) return null;
  const pct = Math.min(100, Math.round((spend / budget) * 100));
  return (
    <div style={{ position: "relative", background: "var(--boop-color-border)", height: 8, borderRadius: 4, minWidth: 120 }}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          width: `${pct}%`,
          background: pct >= 100 ? "var(--boop-accent-bad)" : "var(--boop-accent-good)",
          borderRadius: 4,
        }}
      />
    </div>
  );
}

export function BillingTab({ tenantId, summary }: { tenantId: string; summary: TenantSummary | null }) {
  const billing = useApiData<BillingResponse>("/api/admin/billing");
  const row = billing.data?.tenants?.find((r) => r.tenant_id === tenantId) ?? null;
  if (billing.error) return <p style={errorText}>{billing.error}</p>;
  return (
    <div style={{ maxWidth: 640 }}>
      <h3 style={{ marginTop: 0 }}>Billing</h3>
      <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "var(--boop-font-size)" }}>
        <tbody>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Plan</td>
            <td>{row ? row.plan_display_name : summary?.plan ?? "—"}</td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Monthly price</td>
            <td>{row ? `$${row.monthly_price_usd}` : "—"}</td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Reviews today</td>
            <td>{row ? `${row.reviews_today} of ${row.daily_review_limit}` : summary?.plan_limits ? `0 of ${summary.plan_limits.daily_review_limit}` : "—"}</td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Monthly limit</td>
            <td>{row ? row.monthly_review_limit : summary?.plan_limits?.monthly_review_limit ?? "—"}</td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Spend vs budget</td>
            <td>
              {row ? (
                <>
                  ${row.spend_this_month_usd?.toFixed(2)} of ${row.monthly_budget_usd?.toFixed(2)} {spendBar(row)}
                </>
              ) : "—"}
            </td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Stripe customer</td>
            <td>{row?.stripe_customer_id ? <code>{row.stripe_customer_id}</code> : "—"}</td></tr>
          <tr><td style={{ padding: "4px 12px 4px 0", color: "var(--boop-color-muted)" }}>Stripe subscription</td>
            <td>{row?.stripe_subscription_id ? <code>{row.stripe_subscription_id}</code> : "—"}{row?.stripe_status ? ` (${row.stripe_status})` : ""}</td></tr>
        </tbody>
      </table>
      <p style={mutedText}>Stripe integration is stubbed; link-outs appear when the customer ids land.</p>
    </div>
  );
}
