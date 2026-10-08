"use client";

import type { TenantSummary } from "@boop/api-client/admin-tenant";
import type { components } from "@boop/api-client";
import { Surface, SurfaceHeaderTitle, SpendingBar } from "@boop/ui";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-286c: the billing tab. The per-tenant row comes from
// the platform billing endpoint (BOOP-275e) filtered to this
// tenant; the plan-limits block rides the summary. The
// Stripe columns render the stubs (link-outs appear when
// the ids become non-empty).

type BillingResponse = components["schemas"]["BillingResponse"];
type BillingRow = components["schemas"]["BillingRow"];

function SpendVsBudget({ row }: { row: BillingRow }) {
  const spend = row.spend_this_month_usd ?? 0;
  const budget = row.monthly_budget_usd ?? 0;
  if (budget <= 0) {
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
  const pct = Math.min(100, Math.round((spend / budget) * 100));
  const color =
    pct >= 100 ? "var(--boop-accent-bad)" : "var(--boop-accent-good)";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        minWidth: 160,
      }}
    >
      <span
        style={{
          color: "var(--boop-fg-soft)",
          fontSize: "var(--boop-font-size-2xs)",
          fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
        }}
      >
        ${spend.toFixed(2)} / ${budget.toFixed(2)}
      </span>
      <span style={{ width: 100 }}>
        <SpendingBar
          value={pct / 100}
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
      <p
        style={{
          color: "var(--boop-blocking)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {billing.error}
      </p>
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
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "180px 1fr",
          rowGap: "var(--boop-spacing-sm)",
          columnGap: "var(--boop-spacing-md)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        <span style={{ color: "var(--boop-fg-muted)" }}>Plan</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row ? row.plan_display_name : summary?.plan ?? "—"}
        </span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Monthly price</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row ? `$${row.monthly_price_usd}` : "—"}
        </span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Reviews today</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row
            ? `${row.reviews_today} of ${row.daily_review_limit}`
            : summary?.plan_limits
              ? `0 of ${summary.plan_limits.daily_review_limit}`
              : "—"}
        </span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Monthly limit</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row
            ? row.monthly_review_limit
            : summary?.plan_limits?.monthly_review_limit ?? "—"}
        </span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Spend vs budget</span>
        <span>{row ? <SpendVsBudget row={row} /> : "—"}</span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Stripe customer</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row?.stripe_customer_id ? (
            <code
              style={{
                fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                color: "var(--boop-fg-soft)",
              }}
            >
              {row.stripe_customer_id}
            </code>
          ) : (
            "—"
          )}
        </span>
        <span style={{ color: "var(--boop-fg-muted)" }}>Stripe subscription</span>
        <span style={{ color: "var(--boop-fg)" }}>
          {row?.stripe_subscription_id ? (
            <>
              <code
                style={{
                  fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                  color: "var(--boop-fg-soft)",
                }}
              >
                {row.stripe_subscription_id}
              </code>
              {row.stripe_status ? ` (${row.stripe_status})` : ""}
            </>
          ) : (
            "—"
          )}
        </span>
      </div>
      <p
        style={{
          color: "var(--boop-fg-faint)",
          fontSize: "var(--boop-font-size-2xs)",
          margin: "var(--boop-spacing-lg) 0 0",
        }}
      >
        Stripe integration is stubbed; link-outs appear when the customer
        ids land.
      </p>
    </Surface>
  );
}
