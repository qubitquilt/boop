"use client";

import Link from "next/link";
import { DataTable, TenantStatusBadge } from "@boop/ui";
import type { AdminTenantEntry } from "@boop/api-client/admin";

// BOOP-36: the tenants table. Client component because the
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
            <Link
              href={`/tenants/${encodeURIComponent(t.id)}`}
              className="text-foreground no-underline hover:underline"
            >
              <strong className="font-[540] text-foreground">
                {t.display_name || t.id}
              </strong>
              <div className="mt-0.5 font-mono text-xs text-muted-foreground">
                {t.id}
              </div>
            </Link>
          ),
        },
        { key: "plan", header: "Plan" },
        {
          key: "paused",
          header: "Status",
          render: (t) => <TenantStatusBadge status={t.paused ? "paused" : "active"} />,
        },
        { key: "repo_count", header: "Repos", align: "right" },
        {
          key: "created_at",
          header: "Created",
          value: (t) => t.created_at.slice(0, 10),
        },
      ]}
      rows={tenants}
      rowKey={(t) => t.id}
      emptyLabel="No tenants yet."
      csvFilename="tenants.csv"
    />
  );
}
