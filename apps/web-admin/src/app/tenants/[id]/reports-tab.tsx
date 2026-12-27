"use client";

import { useState } from "react";
import {
  Alert,
  AlertDescription,
  CostTable,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  fromReportByModel,
  fromReportByRepo,
  fromReportBySkill,
} from "@boop/ui";
import type { components } from "@boop/api-client";
import { useApiData } from "../../../lib/use-api-data";

type ReportByModel = components["schemas"]["ReportByModel"];
type ReportBySkill = components["schemas"]["ReportBySkill"];
type ReportByUser = components["schemas"]["ReportByUser"];
type ReportByRepo = components["schemas"]["ReportByRepo"];

const DIMENSIONS = [
  { key: "by-model", label: "By model" },
  { key: "by-skill", label: "By skill" },
  { key: "by-user", label: "By user" },
  { key: "by-repo", label: "By repo" },
] as const;

type Dimension = (typeof DIMENSIONS)[number]["key"];

const PILL =
  "cursor-pointer rounded-sm border bg-transparent px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground";
const PILL_ACTIVE = "border-primary bg-accent text-accent-foreground";

export function ReportsTab({ tenantId }: { tenantId: string }) {
  const [dimension, setDimension] = useState<Dimension>("by-model");
  const report = useApiData<unknown>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/reports/${dimension}`,
  );

  const table = () => {
    switch (dimension) {
      case "by-model":
        return <CostTable rows={fromReportByModel(report.data as ReportByModel)} />;
      case "by-skill":
        return <CostTable rows={fromReportBySkill(report.data as ReportBySkill)} />;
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
        <div className="flex flex-wrap gap-1">
          {DIMENSIONS.map((d) => (
            <button
              key={d.key}
              type="button"
              onClick={() => setDimension(d.key)}
              className={dimension === d.key ? `${PILL} ${PILL_ACTIVE}` : PILL}
            >
              {d.label}
            </button>
          ))}
        </div>
      }
    >
      {report.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{report.error}</AlertDescription>
        </Alert>
      ) : report.loading || !report.data ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        table()
      )}
    </Surface>
  );
}
