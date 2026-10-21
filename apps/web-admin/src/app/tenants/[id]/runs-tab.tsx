"use client";

import { DataTable, RunStatusBadge, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { TenantRunsResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the runs tab (read-only admin mirror of the
// tenant runs list).

type Run = TenantRunsResponse["runs"][number];

export function RunsTab({ tenantId }: { tenantId: string }) {
  const runs = useApiData<TenantRunsResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/runs`,
  );
  if (runs.error) {
    return (
      <p
        style={{
          color: "var(--boop-blocking)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {runs.error}
      </p>
    );
  }
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Runs"
          subtitle="The tenant's review jobs"
        />
      }
      padding={0}
    >
      <DataTable<Run>
        columns={[
          { key: "id", header: "Run" },
          {
            key: "pr",
            header: "PR",
            value: (r) => `${r.owner}/${r.repo}#${r.pr_number}`,
          },
          {
            key: "status",
            header: "Status",
            render: (r) => <RunStatusBadge status={r.status ?? "pending"} />,
            value: (r) => r.status ?? "pending",
          },
          { key: "model", header: "Model" },
          {
            key: "cost_usd",
            header: "Cost",
            align: "right",
            value: (r) => (r.cost_usd != null ? r.cost_usd.toFixed(4) : "—"),
          },
          { key: "total_tokens", header: "Tokens", align: "right" },
          {
            key: "started_at",
            header: "Started",
            value: (r) => r.started_at?.slice(0, 16).replace("T", " ") ?? "—",
          },
          { key: "error", header: "Error" },
        ]}
        rows={runs.data?.runs ?? []}
        rowKey={(r) => r.id ?? ""}
        emptyLabel="No runs yet."
        csvFilename={`runs-${tenantId}.csv`}
      />
    </Surface>
  );
}
