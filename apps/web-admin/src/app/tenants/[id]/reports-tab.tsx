"use client";

import { useState } from "react";
import {
  CostTable,
  fromReportByModel,
  fromReportBySkill,
  fromReportByRepo,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { components } from "@boop/api-client";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the reports tab — the tenant's dimension
// reports rendered through CostTable + the BOOP-35
// mappers. by-user buckets carry no cost, so the mapper's
// zero stays honest.

type ReportByModel = components["schemas"]["ReportByModel"];
type ReportBySkill = components["schemas"]["ReportBySkill"];
type ReportByUser = components["schemas"]["ReportByUser"];
type ReportByRepo = components["schemas"]["ReportByRepo"];

const DIMENSIONS = ["by-model", "by-skill", "by-user", "by-repo"] as const;
type Dimension = (typeof DIMENSIONS)[number];

const PILL = "cursor-pointer rounded-sm border bg-transparent px-2.5 py-1 text-xs text-muted-foreground";
const PILL_ACTIVE = "border-primary bg-accent text-accent-foreground";

export function ReportsTab({ tenantId }: { tenantId: string }) {
  const [dimension, setDimension] = useState<Dimension>("by-model");
  const report = useApiData<unknown>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/reports/${dimension}`,
  );

  const table = () => {
    switch (dimension) {
      case "by-model":
        return (
          <CostTable rows={fromReportByModel(report.data as ReportByModel)} />
        );
      case "by-skill":
        return (
          <CostTable rows={fromReportBySkill(report.data as ReportBySkill)} />
        );
      case "by-user":
        return (
          <CostTable
            rows={
              (report.data as ReportByUser | null)?.buckets?.map((b) => ({
                label: b.login ?? `user_${b.user_id ?? "?"}`,
                count: b.runs ?? 0,
                totalCost: 0,
              })) ?? []
            }
          />
        );
      case "by-repo":
        return <CostTable rows={fromReportByRepo(report.data as ReportByRepo)} />;
    }
  };

  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Reports"
          subtitle="Cost and runs by dimension"
        />
      }
      actions={
        <div className="flex gap-1">
          {DIMENSIONS.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDimension(d)}
              className={dimension === d ? `${PILL} ${PILL_ACTIVE}` : PILL}
            >
              {d}
            </button>
          ))}
        </div>
      }
    >
      {report.error ? (
        <p className="m-0 text-sm text-destructive">
          {report.error}
        </p>
      ) : report.data ? (
        table()
      ) : (
        <p className="text-sm text-muted-foreground">
          Loading report…
        </p>
      )}
    </Surface>
  );
}
