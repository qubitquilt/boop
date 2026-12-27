"use client";

import Link from "next/link";
import { DataTable } from "@boop/ui";
import type { components } from "@boop/api-client";

type Rollup = components["schemas"]["TenantRollup"];

export function LeaderboardTable({ rows }: { rows: Rollup[] }) {
  return (
    <DataTable<Rollup>
      columns={[
        {
          key: "display_name",
          header: "Tenant",
          value: (t) => t.display_name,
          render: (t) => (
            <Link
              href={`/tenants/${encodeURIComponent(t.tenant_id)}`}
              className="font-medium text-link underline-offset-4 hover:underline"
            >
              {t.display_name}
            </Link>
          ),
        },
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
