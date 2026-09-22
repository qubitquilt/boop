import type { Meta, StoryObj } from "@storybook/react";
import { TimeSeriesChart } from "./index";

const meta: Meta<typeof TimeSeriesChart> = {
  component: TimeSeriesChart,
};
export default meta;
type Story = StoryObj<typeof TimeSeriesChart>;

export const AreaSeries: Story = {
  args: {
    label: "Runs per day",
    variant: "area",
    points: [
      { ts: "2026-09-01T00:00:00Z", value: 3 },
      { ts: "2026-09-02T00:00:00Z", value: 7 },
      { ts: "2026-09-03T00:00:00Z", value: 5 },
      { ts: "2026-09-04T00:00:00Z", value: 11 },
      { ts: "2026-09-05T00:00:00Z", value: 9 },
      { ts: "2026-09-06T00:00:00Z", value: 14 },
    ],
  },
};

export const LineSeries: Story = {
  args: {
    label: "Cost per day (USD)",
    variant: "line",
    formatValue: (v) => `$${v.toFixed(2)}`,
    points: [
      { ts: "2026-09-01T00:00:00Z", value: 1.2 },
      { ts: "2026-09-02T00:00:00Z", value: 0.8 },
      { ts: "2026-09-03T00:00:00Z", value: 2.4 },
      { ts: "2026-09-04T00:00:00Z", value: 1.9 },
    ],
  },
};

export const Empty: Story = {
  args: { label: "Runs per day", points: [] },
};
