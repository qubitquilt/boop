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

const pillBase: React.CSSProperties = {
  padding: "4px 10px",
  borderRadius: "var(--boop-radius-sm)",
  // Longhand border properties: pillActive overrides borderColor, and
  // mixing the `border` shorthand with `borderColor` on rerender makes
  // React warn (and can leave a stale color).
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--boop-border)",
  background: "transparent",
  color: "var(--boop-fg-soft)",
  fontSize: "var(--boop-font-size-2xs)",
  cursor: "pointer",
  fontFamily: "inherit",
};

const pillActive: React.CSSProperties = {
  ...pillBase,
  background: "var(--boop-accent-soft)",
  color: "var(--boop-accent-on-soft)",
  borderColor: "var(--boop-accent)",
};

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
        <div style={{ display: "flex", gap: 4 }}>
          {DIMENSIONS.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => setDimension(d)}
              style={dimension === d ? pillActive : pillBase}
            >
              {d}
            </button>
          ))}
        </div>
      }
    >
      {report.error ? (
        <p
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          {report.error}
        </p>
      ) : report.data ? (
        table()
      ) : (
        <p
          style={{
            color: "var(--boop-fg-faint)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          Loading report…
        </p>
      )}
    </Surface>
  );
}
