"use client";

import { useState } from "react";
import { CostTable, fromReportByModel, fromReportBySkill, fromReportByRepo } from "@boop/ui";
import type { components } from "@boop/api-client";
import { useApiData, errorText } from "../../../lib/use-api-data";

// BOOP-286c: the reports tab — the tenant's dimension
// reports rendered through CostTable + the BOOP-278
// mappers. by-user buckets carry no cost, so the mapper's
// zero stays honest.

type ReportByModel = components["schemas"]["ReportByModel"];
type ReportBySkill = components["schemas"]["ReportBySkill"];
type ReportByUser = components["schemas"]["ReportByUser"];
type ReportByRepo = components["schemas"]["ReportByRepo"];

const DIMENSIONS = ["by-model", "by-skill", "by-user", "by-repo"] as const;
type Dimension = (typeof DIMENSIONS)[number];

export function ReportsTab({ tenantId }: { tenantId: string }) {
  const [dimension, setDimension] = useState<Dimension>("by-model");
  const report = useApiData<unknown>(`/api/admin/tenants/${encodeURIComponent(tenantId)}/reports/${dimension}`);

  const table = () => {
    switch (dimension) {
      case "by-model":
        return <CostTable rows={fromReportByModel(report.data as ReportByModel)} />;
      case "by-skill":
        return <CostTable rows={fromReportBySkill(report.data as ReportBySkill)} />;
      case "by-user":
        return <CostTable rows={(report.data as ReportByUser | null)?.buckets?.map((b) => ({
          label: b.login ?? `user_${b.user_id ?? "?"}`,
          count: b.runs ?? 0,
          totalCost: 0,
        })) ?? []} />;
      case "by-repo":
        return <CostTable rows={fromReportByRepo(report.data as ReportByRepo)} />;
    }
  };

  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: "1rem" }}>
        {DIMENSIONS.map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => setDimension(d)}
            style={{
              padding: "4px 10px",
              cursor: "pointer",
              background: dimension === d ? "var(--boop-color-fg)" : "transparent",
              color: dimension === d ? "var(--boop-color-bg)" : "inherit",
              border: "1px solid var(--boop-color-border)",
              borderRadius: 4,
            }}
          >
            {d}
          </button>
        ))}
      </div>
      {report.error ? (
        <p style={errorText}>{report.error}</p>
      ) : table()}
    </div>
  );
}
