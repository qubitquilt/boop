import type { Meta, StoryObj } from "@storybook/react";
import { FeedbackForm } from "./index";

const findings = [
  {
    pk: 101,
    path: "apps/runner/src/poller.ts",
    line: 42,
    title: "Unbounded poll interval drift",
  },
  {
    pk: 102,
    path: "apps/receiver/server/handler.go",
    line: 310,
    title: "Race on ack map",
  },
];

const meta: Meta<typeof FeedbackForm> = {
  component: FeedbackForm,
};
export default meta;
type Story = StoryObj<typeof FeedbackForm>;

export const Default: Story = {
  render: () => <FeedbackForm findings={findings} onSubmit={async () => {}} />,
};

export const Error: Story = {
  render: () => (
    <div>
      <p style={{ fontSize: 12, color: "#6b7280" }}>
        Press "Submit feedback" without picking anything.
      </p>
      <FeedbackForm findings={findings} onSubmit={async () => {}} />
    </div>
  ),
};

export const Submitted: Story = {
  render: () => (
    <div>
      <p style={{ fontSize: 12, color: "#6b7280" }}>
        Posts this payload shape (FeedbackRequest) through onSubmit, then
        resets.
      </p>
      <FeedbackForm findings={findings} onSubmit={async () => {}} />
    </div>
  ),
};

export const Disabled: Story = {
  render: () => (
    <FeedbackForm findings={findings} onSubmit={async () => {}} disabled />
  ),
};
