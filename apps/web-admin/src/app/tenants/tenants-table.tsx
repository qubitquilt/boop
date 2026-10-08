"use client";

import Link from "next/link";
import { DataTable, RunStatusBadge } from "@boop/ui";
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
            <Link
              href={`/tenants/${encodeURIComponent(t.id)}`}
              style={{
                color: "var(--boop-fg)",
                textDecoration: "none",
              }}
            >
              <strong
                style={{
                  color: "var(--boop-fg)",
                  fontWeight: 540,
                }}
              >
                {t.display_name || t.id}
              </strong>
              <div
                style={{
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-2xs)",
                  marginTop: 2,
                  fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                }}
              >
                {t.id}
              </div>
            </Link>
          ),
        },
        { key: "plan", header: "Plan" },
        {
          key: "paused",
          header: "Status",
          render: (t) =>
            t.paused ? (
              <RunStatusBadge status="canceled" />
            ) : (
              <RunStatusBadge status="succeeded" />
            ),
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
