"use client";

import { useMemo, useState } from "react";
import type { components } from "@boop/api-client";
import { toCsvMatrix } from "../csv";

type ReportByModel = components["schemas"]["ReportByModel"];
type ReportBySkill = components["schemas"]["ReportBySkill"];
type ReportByUser = components["schemas"]["ReportByUser"];
type ReportByRepo = components["schemas"]["ReportByRepo"];

export type CostRow = {
  label: string; // model / skill / user / repo / tenant
  count: number;
  tokens?: number;
  promptCost?: number;
  completionCost?: number;
  totalCost: number;
};

export type CostTableColumn =
  | "label"
  | "count"
  | "tokens"
  | "promptCost"
  | "completionCost"
  | "totalCost";

export type CostTableProps = {
  rows: CostRow[];
  pageSize?: number;
  onExportCsv?: (rows: CostRow[]) => void;
};

function pivotBy<T extends { runs?: number; cost_usd?: number }>(
  buckets: T[] | undefined,
  key: keyof T,
): CostRow[] {
  const map = new Map<string, CostRow>();
  for (const b of buckets ?? []) {
    const label = String(b[key] ?? "unknown");
    const row = map.get(label) ?? { label, count: 0, totalCost: 0 };
    row.count += b.runs ?? 0;
    row.totalCost += b.cost_usd ?? 0;
    map.set(label, row);
  }
  return [...map.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// Convenience mappers: spec report buckets carry runs + cost_usd aggregated
// per time bucket; the primitive's neutral row is one line per key (278c).
export const fromReportByModel = (r: ReportByModel): CostRow[] =>
  pivotBy(r.buckets, "model");
export const fromReportBySkill = (r: ReportBySkill): CostRow[] =>
  pivotBy(r.buckets, "skill");
export const fromReportByUser = (r: ReportByUser): CostRow[] =>
  (r.buckets ?? []).map((b) => ({
    label: b.login ?? `user_${b.user_id ?? "?"}`,
    count: b.runs ?? 0,
    totalCost: 0, // the by-user bucket carries no cost_usd in the spec
  }));
export const fromReportByRepo = (r: ReportByRepo): CostRow[] =>
  (r.buckets ?? []).map((b) => ({
    label: `${b.owner ?? "?"}/${b.repo ?? "?"}`,
    count: b.runs ?? 0,
    totalCost: b.cost_usd ?? 0,
  }));

const money = (n: number) => `$${n.toFixed(4).replace(/\.?0+$/, "")}`;
const columns: {
  key: CostTableColumn;
  header: string;
  format?: (r: CostRow) => string;
}[] = [
  { key: "label", header: "Name" },
  { key: "count", header: "Runs" },
  {
    key: "tokens",
    header: "Tokens",
    format: (r) => (r.tokens == null ? "—" : String(r.tokens)),
  },
  {
    key: "promptCost",
    header: "Prompt",
    format: (r) => (r.promptCost == null ? "—" : money(r.promptCost)),
  },
  {
    key: "completionCost",
    header: "Completion",
    format: (r) => (r.completionCost == null ? "—" : money(r.completionCost)),
  },
  { key: "totalCost", header: "Total", format: (r) => money(r.totalCost) },
];

export function toCsv(rows: CostRow[]): string {
  // BOOP-279 D7: the escaping/quoting now lives in the
  // shared csv.ts util; this wrapper keeps CostRow's
  // column-shaped export for the run-level cost surfaces.
  return toCsvMatrix([
    columns.map((c) => c.header),
    ...rows.map((r) =>
      columns.map((c) => (c.format ? c.format(r) : (r[c.key] ?? ""))),
    ),
  ]);
}

// Hand-rolled Blob download — no util library (BOOP-278 D2;
// the Blob itself moved to the shared csv.ts in BOOP-279).
export function downloadCsv(rows: CostRow[], filename = "costs.csv"): void {
  const blob = new Blob([toCsv(rows)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

export function CostTable({
  rows,
  pageSize = 20,
  onExportCsv,
}: CostTableProps) {
  const [sortKey, setSortKey] = useState<CostTableColumn>("totalCost");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(0);

  const sorted = useMemo(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = a[sortKey] ?? null;
      const bv = b[sortKey] ?? null;
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "string" && typeof bv === "string")
        return av.localeCompare(bv) * dir;
      return ((av as number) - (bv as number)) * dir;
    });
  }, [rows, sortKey, sortDir]);

  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = sorted.slice(current * pageSize, (current + 1) * pageSize);

  const toggleSort = (key: CostTableColumn) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const cell: React.CSSProperties = {
    padding: "10px 14px",
    textAlign: "right",
    fontSize: "var(--boop-font-size)",
    color: "var(--boop-fg-soft)",
  };
  const labelCell: React.CSSProperties = { ...cell, textAlign: "left" };

  return (
    <div>
      <div
        style={{
          display: "flex",
          justifyContent: "flex-end",
          marginBottom: "var(--boop-spacing-sm)",
        }}
      >
        <button
          type="button"
          onClick={() => (onExportCsv ? onExportCsv(rows) : downloadCsv(rows))}
          style={{
            background: "transparent",
            border: "1px solid var(--boop-border-strong)",
            color: "var(--boop-fg-soft)",
            borderRadius: "var(--boop-radius-sm)",
            padding: "4px 10px",
            fontSize: "var(--boop-font-size-xs)",
            cursor: "pointer",
          }}
        >
          Export CSV
        </button>
      </div>
      <div
        data-boop-scroll-x
        style={{
          border: "1px solid var(--boop-border)",
          borderRadius: "var(--boop-radius-md)",
          background: "var(--boop-surface)",
          overflow: "hidden",
        }}
      >
        <table
          style={{
            borderCollapse: "collapse",
            width: "100%",
            fontSize: "var(--boop-font-size)",
          }}
        >
          <thead>
            <tr>
              {columns.map((c) => (
                <th
                  key={c.key}
                  onClick={() => toggleSort(c.key)}
                  style={{
                    ...cell,
                    cursor: "pointer",
                    background: "var(--boop-bg)",
                    color: "var(--boop-fg-muted)",
                    fontWeight: 500,
                    fontSize: "var(--boop-font-size-2xs)",
                    textTransform: "uppercase",
                    letterSpacing: "0.07em",
                    borderBottom: "1px solid var(--boop-border)",
                  }}
                  title={`Sort by ${c.header}`}
                >
                  {c.header}{" "}
                  {sortKey === c.key ? (sortDir === "asc" ? "▲" : "▼") : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={r.label}>
                {columns.map((c, idx) => (
                  <td
                    key={c.key}
                    style={{
                      ...(idx === 0 ? labelCell : cell),
                      borderBottom: "1px solid var(--boop-border-soft)",
                    }}
                  >
                    {c.format ? c.format(r) : r[c.key]}
                  </td>
                ))}
              </tr>
            ))}
            {visible.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length}
                  style={{
                    ...cell,
                    textAlign: "center",
                    color: "var(--boop-fg-faint)",
                    padding: "20px 14px",
                  }}
                >
                  No cost data for this range.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {pages > 1 ? (
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-sm)",
            marginTop: "var(--boop-spacing-sm)",
            color: "var(--boop-fg-muted)",
            fontSize: "var(--boop-font-size-xs)",
            alignItems: "center",
          }}
        >
          <button
            type="button"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
            style={{
              background: "transparent",
              border: "1px solid var(--boop-border-strong)",
              color: "var(--boop-fg-soft)",
              borderRadius: "var(--boop-radius-sm)",
              padding: "3px 9px",
              cursor: current === 0 ? "default" : "pointer",
              opacity: current === 0 ? 0.4 : 1,
            }}
          >
            Prev
          </button>
          <span>
            Page {current + 1} of {pages}
          </span>
          <button
            type="button"
            disabled={current >= pages - 1}
            onClick={() => setPage(current + 1)}
            style={{
              background: "transparent",
              border: "1px solid var(--boop-border-strong)",
              color: "var(--boop-fg-soft)",
              borderRadius: "var(--boop-radius-sm)",
              padding: "3px 9px",
              cursor: current >= pages - 1 ? "default" : "pointer",
              opacity: current >= pages - 1 ? 0.4 : 1,
            }}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}
