"use client";

import { DataTable } from "@boop/ui";
import type { components } from "@boop/api-client";

// BOOP-287a: the per-tenant leaderboard. Client component —
// the DataTable columns are functions, which cannot cross
// the server→client boundary (the same split the tenants
// list uses).

type Rollup = components["schemas"]["TenantRollup"];

export function LeaderboardTable({ rows }: { rows: Rollup[] }) {
  return (
    <DataTable<Rollup>
      columns={[
        { key: "display_name", header: "Tenant" },
        { key: "plan", header: "Plan" },
        { key: "runs", header: "Runs", align: "right" },
        { key: "errors", header: "Errors", align: "right" },
        { key: "cost", header: "Cost", align: "right", value: (t) => t.cost?.toFixed(2) ?? "0.00" },
        { key: "byok_pct", header: "BYOK %", align: "right", value: (t) => (t.byok_pct ?? 0).toFixed(0) },
      ]}
      rows={rows}
      rowKey={(t) => t.tenant_id}
      emptyLabel="No tenants."
      csvFilename="leaderboard.csv"
    />
  );
}
