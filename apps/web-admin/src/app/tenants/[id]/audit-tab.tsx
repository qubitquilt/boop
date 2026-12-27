"use client";

import {
  Alert,
  AlertDescription,
  DataTable,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  downloadCsvFile,
  toCsvMatrix,
} from "@boop/ui";
import type { TenantAuditResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

type Event = TenantAuditResponse["events"][number];

export function AuditTab({ tenantId }: { tenantId: string }) {
  const audit = useApiData<TenantAuditResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/audit`,
  );
  const events = audit.data?.events ?? [];
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Audit"
          subtitle="Events scoped to this tenant"
        />
      }
    >
      {audit.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{audit.error}</AlertDescription>
        </Alert>
      ) : !audit.data ? (
        <Skeleton className="h-36 w-full" />
      ) : (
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
      )}
    </Surface>
  );
}
