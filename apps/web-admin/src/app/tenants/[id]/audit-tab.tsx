"use client";

import { DataTable, Surface, SurfaceHeaderTitle, toCsvMatrix, downloadCsvFile } from "@boop/ui";
import type { TenantAuditResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the tenant audit tab (read-only mirror). The
// platform-level audit page (/audit) covers the whole
// fleet; this one is scoped to the tenant's members'
// actions, exactly like the tenant UI's page.

type Event = TenantAuditResponse["events"][number];

export function AuditTab({ tenantId }: { tenantId: string }) {
  const audit = useApiData<TenantAuditResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/audit`,
  );
  if (audit.error) {
    return (
      <p
        style={{
          color: "var(--boop-blocking)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {audit.error}
      </p>
    );
  }
  const events = audit.data?.events ?? [];
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Audit"
          subtitle="Events scoped to this tenant"
        />
      }
      padding={0}
    >
      <DataTable<Event>
        columns={[
          {
            key: "OccurredAt",
            header: "When",
            value: (e) => e.OccurredAt?.replace("T", " ").slice(0, 19) ?? "—",
          },
          { key: "Action", header: "Action" },
          { key: "Actor", header: "Actor" },
          { key: "TargetID", header: "Target" },
          {
            key: "Details",
            header: "Details",
            value: (e) =>
              (e.Details?.length ?? 0) > 80
                ? `${e.Details?.slice(0, 80)}…`
                : e.Details,
          },
        ]}
        rows={events}
        rowKey={(e) => String(e.ID ?? `${e.Action}-${e.OccurredAt}`)}
        emptyLabel="No audit events."
        csvFilename={`audit-${tenantId}.csv`}
        onExportCsv={(rows) =>
          downloadCsvFile(
            toCsvMatrix([
              ["occurred_at", "action", "actor", "target", "details"],
              ...rows.map((e) => [
                e.OccurredAt ?? "",
                e.Action ?? "",
                e.Actor ?? "",
                e.TargetID ?? "",
                e.Details ?? "",
              ]),
            ]),
            `audit-${tenantId}.csv`,
          )
        }
      />
    </Surface>
  );
}
