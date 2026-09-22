import type { Meta, StoryObj } from "@storybook/react";
import { TimeRangePicker } from "./index";

const meta: Meta<typeof TimeRangePicker> = {
  component: TimeRangePicker,
};
export default meta;
type Story = StoryObj<typeof TimeRangePicker>;

export const Default: Story = {
  render: () => {
    const value = {
      from: new Date(Date.now() - 7 * 86400_000).toISOString(),
      to: new Date().toISOString(),
    };
    return <TimeRangePicker value={value} onChange={() => {}} />;
  },
};

export const CustomRange: Story = {
  render: () => {
    // Neither a preset "from" nor "to" — picker boots into custom mode.
    const value = {
      from: "2026-09-01T09:00:00.000Z",
      to: "2026-09-05T17:30:00.000Z",
    };
    return <TimeRangePicker value={value} onChange={() => {}} />;
  },
};
