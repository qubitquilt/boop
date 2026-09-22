import type { Meta, StoryObj } from "@storybook/react";
import type { components } from "@boop/api-client";
import { KpiCard } from "./index";

const meta: Meta<typeof KpiCard> = {
  component: KpiCard,
};
export default meta;
type Story = StoryObj<typeof KpiCard>;

export const Default: Story = {
  args: {
    label: "Runs today",
    value: 128,
    delta: { pct: 12, direction: "up", caption: "vs yesterday" },
    series: [4, 9, 7, 11, 8, 14, 12],
    accent: "good",
  },
};

// BOOP-278 D3: prove the generated spec shapes map onto the card props.
export const FromKpiBlock: Story = {
  render: () => {
    const admin: components["schemas"]["KpiBlock"] = {
      active_tenants: 42,
      runs_today: 314,
      success_rate: 0.9742,
      cost_today: 21.37,
      mrr: 1890,
      error_budget_pct: 88,
    };
    const tenant: components["schemas"]["TenantKpi"] = {
      reviews_today: 18,
      daily_review_limit: 25,
      success_rate: 0.98,
      cost_this_month: 143.2,
      monthly_budget_usd: 300,
      active_members: 6,
    };
    return (
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <KpiCard label="Active tenants" value={admin.active_tenants} />
        <KpiCard
          label="Success rate"
          value={`${(admin.success_rate * 100).toFixed(1)}%`}
          accent={admin.success_rate >= 0.95 ? "good" : "bad"}
          delta={{
            pct: admin.error_budget_pct,
            direction: "flat",
            caption: "error budget remaining",
          }}
        />
        <KpiCard label="Cost today" value={`$${admin.cost_today.toFixed(2)}`} />
        <KpiCard
          label="Reviews today"
          value={tenant.reviews_today ?? 0}
          delta={{
            pct: Math.round(
              ((tenant.reviews_today ?? 0) / (tenant.daily_review_limit || 1)) *
                100,
            ),
            direction: "flat",
            caption: `of ${tenant.daily_review_limit} daily limit`,
          }}
        />
      </div>
    );
  },
};
