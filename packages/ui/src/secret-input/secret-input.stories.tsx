import type { Meta, StoryObj } from "@storybook/react";
import { SecretInput } from "./index";

const meta: Meta<typeof SecretInput> = {
  component: SecretInput,
};
export default meta;
type Story = StoryObj<typeof SecretInput>;

export const Default: Story = {
  args: {
    fingerprint: "abcd1234",
    rotatedAt: "2026-09-01T00:00:00Z",
  },
};

export const ReplaceFlow: Story = {
  render: () => (
    <div>
      <p style={{ fontSize: 12, color: "#6b7280" }}>
        Type a value — "Replace" enables; blur clears the field.
      </p>
      <SecretInput
        fingerprint="abcd1234"
        rotatedAt="2026-09-01T00:00:00Z"
        onReplace={async () => {}}
      />
    </div>
  ),
};

export const Disabled: Story = {
  args: {
    fingerprint: "abcd1234",
    disabled: true,
  },
};
