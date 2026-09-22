import type { Meta, StoryObj } from "@storybook/react";
import { BarSeriesChart, DonutChart } from "./index";

const meta: Meta<typeof BarSeriesChart> = {
  component: BarSeriesChart,
};
export default meta;
type Story = StoryObj<typeof BarSeriesChart>;

export const ByModelBars: Story = {
  args: {
    label: "Runs by model (30d)",
    entries: [
      { label: "claude-3.5-sonnet", value: 34 },
      { label: "gpt-4o", value: 21 },
      { label: "llama-3.1-70b", value: 8 },
    ],
  },
};

export const EmptyBars: Story = {
  args: { label: "Runs by skill (30d)", entries: [] },
};

export const ModelMixDonut: Story = {
  render: () => (
    <DonutChart
      label="Cost share by model"
      formatValue={(v) => `$${v.toFixed(2)}`}
      entries={[
        { label: "claude-3.5-sonnet", value: 41.2 },
        { label: "gpt-4o", value: 17.5 },
        { label: "llama-3.1-70b", value: 6.3 },
      ]}
    />
  ),
};

export const EmptyDonut: Story = {
  render: () => <DonutChart label="Cost share by model" entries={[]} />,
};
