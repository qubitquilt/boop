import type { Meta, StoryObj } from "@storybook/react";
import {
  RoleGate,
  registerRoleAccessor,
  resetRoleAccessor,
  type ClaimsAccessor,
} from "./index";

const meta: Meta<typeof RoleGate> = {
  component: RoleGate,
};
export default meta;
type Story = StoryObj<typeof RoleGate>;

function withAccessor(accessor: ClaimsAccessor, node: React.ReactNode) {
  registerRoleAccessor(accessor);
  return <RoleGate role="admin">{node}</RoleGate>;
}

export const Allowed: Story = {
  render: () =>
    withAccessor(
      () => ({ role: "admin" }),
      <div style={{ border: "1px solid #d1d5db", padding: 12 }}>
        Admin-only panel
      </div>,
    ),
};

// In the app there is no forbidden UI (RoleGate returns null); this mock
// accessor story is the forbidden rendering BOOP-278's exit criterion asks for.
export const Forbidden: Story = {
  render: () => (
    <div>
      <div
        style={{
          border: "1px solid #fee2e2",
          background: "#fee2e2",
          padding: 12,
          marginBottom: 8,
        }}
      >
        What a forbidden user sees: nothing (RoleGate renders null).
      </div>
      {withAccessor(
        () => ({ role: "member" }),
        <div style={{ border: "1px solid #d1d5db", padding: 12 }}>
          Admin-only panel (hidden below)
        </div>,
      )}
      <button
        type="button"
        onClick={resetRoleAccessor}
        style={{ marginTop: 8 }}
      >
        reset accessor
      </button>
    </div>
  ),
};
