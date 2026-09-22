import type { Meta, StoryObj } from "@storybook/react";
import { PrStatusBadge } from "./index";

const meta: Meta<typeof PrStatusBadge> = {
  component: PrStatusBadge,
};
export default meta;
type Story = StoryObj<typeof PrStatusBadge>;

export const None: Story = { args: { status: "none" } };
export const InFlight: Story = { args: { status: "in_flight" } };
export const Reviewed: Story = { args: { status: "reviewed" } };
export const Skipped: Story = { args: { status: "skipped" } };
export const Failed: Story = { args: { status: "failed" } };
