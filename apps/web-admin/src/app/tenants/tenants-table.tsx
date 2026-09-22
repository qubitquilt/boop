"use client";

import Link from "next/link";
import { DataTable } from "@boop/ui";
import type { AdminTenantEntry } from "@boop/api-client/admin";

// BOOP-279c: the tenants table. Client component because the
// DataTable primitive is interactive (sort, pagination, CSV)
// and column definitions are functions, which cannot cross
// the server→client boundary — the server page fetches the
// rows and hands them over as plain data.

export function TenantsTable({ tenants }: { tenants: AdminTenantEntry[] }) {
  return (
    <DataTable<AdminTenantEntry>
      columns={[
        {
          key: "display_name",
          header: "Tenant",
          render: (t) => (
            <Link href={`/tenants/${encodeURIComponent(t.id)}`} style={{ color: "inherit" }}>
              {t.display_name || t.id}
            </Link>
          ),
        },
        { key: "id", header: "ID" },
        { key: "plan", header: "Plan" },
        { key: "paused", header: "Paused", value: (t) => (t.paused ? "yes" : "no") },
        { key: "repo_count", header: "Repos", align: "right" },
        { key: "created_at", header: "Created", value: (t) => t.created_at.slice(0, 10) },
      ]}
      rows={tenants}
      rowKey={(t) => t.id}
      emptyLabel="No tenants yet."
      csvFilename="tenants.csv"
    />
  );
}
