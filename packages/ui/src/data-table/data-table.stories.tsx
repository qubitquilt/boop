import type { Meta, StoryObj } from "@storybook/react";
import type { components } from "@boop/api-client";
import { DataTable } from "./index";

const meta: Meta<typeof DataTable<Row>> = {
  component: DataTable,
};
export default meta;
type Story = StoryObj<typeof DataTable<Row>>;

type Row = { name: string; plan: string; paused: boolean; repos: number };

const columns = [
  { key: "name", header: "Tenant" },
  { key: "plan", header: "Plan" },
  {
    key: "paused",
    header: "Paused",
    value: (r: Row) => (r.paused ? "yes" : "no"),
  },
  { key: "repos", header: "Repos", align: "right" as const },
];

export const Default: Story = {
  args: {
    columns,
    rows: [
      { name: "homelab", plan: "power_solo", paused: false, repos: 3 },
      { name: "acme", plan: "team", paused: false, repos: 11 },
      { name: "old-client", plan: "solo", paused: true, repos: 1 },
    ],
    rowKey: (r) => r.name,
    csvFilename: "tenants.csv",
  },
};

export const Empty: Story = {
  args: {
    columns,
    rows: [],
    rowKey: (r) => r.name,
    emptyLabel: "No tenants yet.",
  },
};

// Spec alignment (BOOP-279 D7): the tenants list shape.
export const FromAdminTenantList: Story = {
  render: () => {
    const page: components["schemas"]["AdminTenantListResponse"] = {
      tenants: [
        {
          id: "homelab",
          display_name: "Homelab",
          plan: "power_solo",
          paused: false,
          repo_count: 3,
          created_at: "2026-09-14T00:00:00Z",
        },
        {
          id: "acme",
          display_name: "Acme Corp",
          plan: "team",
          paused: true,
          repo_count: 11,
          created_at: "2026-09-15T00:00:00Z",
        },
      ],
      next_cursor: "",
    };
    return (
      <DataTable
        columns={[
          { key: "display_name", header: "Tenant" },
          { key: "plan", header: "Plan" },
          {
            key: "paused",
            header: "Paused",
            value: (t) => (t.paused ? "yes" : "no"),
          },
          { key: "repo_count", header: "Repos", align: "right" },
          {
            key: "created_at",
            header: "Created",
            value: (t) => t.created_at.slice(0, 10),
          },
        ]}
        rows={page.tenants}
        rowKey={(t) => t.id}
      />
    );
  },
};
