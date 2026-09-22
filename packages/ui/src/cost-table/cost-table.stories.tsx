import type { Meta, StoryObj } from "@storybook/react";
import type { components } from "@boop/api-client";
import { CostTable, fromReportByModel } from "./index";

const meta: Meta<typeof CostTable> = {
  component: CostTable,
};
export default meta;
type Story = StoryObj<typeof CostTable>;

export const Default: Story = {
  args: {
    rows: [
      {
        label: "claude-opus-4",
        count: 41,
        tokens: 128_000,
        promptCost: 1.2,
        completionCost: 0.44,
        totalCost: 1.64,
      },
      {
        label: "claude-sonnet-4",
        count: 120,
        tokens: 310_000,
        promptCost: 0.9,
        completionCost: 0.31,
        totalCost: 1.21,
      },
      {
        label: "gpt-5-mini",
        count: 15,
        tokens: 42_000,
        promptCost: 0.04,
        completionCost: 0.02,
        totalCost: 0.06,
      },
    ],
  },
};

export const SortedByCount: Story = {
  args: {
    rows: [
      { label: "a-model", count: 3, totalCost: 0.2 },
      { label: "b-model", count: 99, totalCost: 5.1 },
      { label: "c-model", count: 17, totalCost: 1.3 },
    ],
  },
};

export const Empty: Story = {
  args: { rows: [] },
};

// Spec alignment (BOOP-278 D3): map the generated report bucket shape.
export const FromReportByModel: Story = {
  render: () => {
    const report: components["schemas"]["ReportByModel"] = {
      bucket: "day",
      from: "2026-09-14T00:00:00Z",
      to: "2026-09-21T00:00:00Z",
      buckets: [
        {
          bucket_start: "2026-09-20T00:00:00Z",
          model: "claude-opus-4",
          runs: 10,
          cost_usd: 0.42,
        },
        {
          bucket_start: "2026-09-21T00:00:00Z",
          model: "claude-opus-4",
          runs: 6,
          cost_usd: 0.28,
        },
        {
          bucket_start: "2026-09-20T00:00:00Z",
          model: "gpt-5-mini",
          runs: 4,
          cost_usd: 0.02,
        },
      ],
    };
    return <CostTable {...{ rows: fromReportByModel(report) }} />;
  },
};
