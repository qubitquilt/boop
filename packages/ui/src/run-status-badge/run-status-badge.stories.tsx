import type { Meta, StoryObj } from "@storybook/react";
import { RunStatusBadge } from "./index";

const meta: Meta<typeof RunStatusBadge> = {
  component: RunStatusBadge,
};
export default meta;
type Story = StoryObj<typeof RunStatusBadge>;

export const Default: Story = {
  args: { status: "succeeded" },
};

export const AllStates: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <RunStatusBadge status="pending" />
      <RunStatusBadge status="running" />
      <RunStatusBadge status="succeeded" />
      <RunStatusBadge status="failed" />
      <RunStatusBadge status="canceled" />
    </div>
  ),
};
