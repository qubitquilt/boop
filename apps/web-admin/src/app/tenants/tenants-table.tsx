"use client";

import Link from "next/link";
import { Badge, DataTable } from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
import type { AdminTenantEntry } from "@boop/api-client/admin";

// BOOP-36: the tenants table. Client component because the
// DataTable primitive is interactive (sort, pagination, CSV)
// and column definitions are functions, which cannot cross
// the server→client boundary — the server page fetches the
// rows and hands them over as plain data.

// A tenant is not a run: its state is active or paused, not the
// RunStatus vocabulary ("Completed" on a tenant row read as if the
// tenant were a job). Same badge shape as the status badges — dot
// glyph first, word after — with the tenant's own two states.
function TenantStatusBadge({ paused }: { paused: boolean }) {
  return (
    <Badge
      variant="outline"
      data-testid={`tenant-status-${paused ? "paused" : "active"}`}
      className={cn(
        "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
        paused ? "border-border text-muted-foreground" : "border-border text-status-succeeded-fg",
      )}
    >
      <span aria-hidden>{paused ? "○" : "●"}</span>
      {paused ? "Paused" : "Active"}
    </Badge>
  );
}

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
          render: (t) => <TenantStatusBadge paused={t.paused} />,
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
