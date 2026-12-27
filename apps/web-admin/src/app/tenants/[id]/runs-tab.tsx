"use client";

import Link from "next/link";
import {
  Alert,
  AlertDescription,
  DataTable,
  RunStatusBadge,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { TenantRunsResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

type Run = TenantRunsResponse["runs"][number];

export function RunsTab({ tenantId }: { tenantId: string }) {
  const runs = useApiData<TenantRunsResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/runs`,
  );
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Runs"
          subtitle="The tenant's review jobs"
        />
      }
    >
      {runs.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{runs.error}</AlertDescription>
        </Alert>
      ) : !runs.data ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <DataTable<Run>
          columns={[
            {
              key: "id",
              header: "Run",
              value: (r) => r.id ?? "",
              render: (r) =>
                r.id ? (
                  <Link
                    href={`/runs/${encodeURIComponent(r.id)}`}
                    className="font-mono text-xs text-link hover:underline"
                  >
                    {r.id.slice(0, 8)}
                  </Link>
                ) : (
                  "—"
                ),
            },
            {
              key: "pr",
              header: "PR",
              value: (r) => `${r.owner}/${r.repo}#${r.pr_number}`,
              render: (r) =>
                r.id ? (
                  <Link
                    href={`/runs/${encodeURIComponent(r.id)}`}
                    className="text-link hover:underline"
                  >
                    {r.owner}/{r.repo}#{r.pr_number}
                  </Link>
                ) : (
                  `${r.owner}/${r.repo}#${r.pr_number}`
                ),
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
      )}
    </Surface>
  );
}
