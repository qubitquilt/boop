"use client";

// BOOP-279 D7: the generic sortable table primitive. The
// tenants list (AdminTenantEntry), the metrics leaderboard
// (TenantRollup), the audit page, and the billing page all
// render plan- or entry-shaped rows — none of them are
// cost-shaped, so they share this instead of bending
// CostTable (which stays for the run-level cost reports).

import { useMemo, useState } from "react";
import { toCsvMatrix, downloadCsvFile } from "../csv";

export type DataTableColumn<T> = {
  key: string;
  header: string;
  /** Sort + CSV value; defaults to row[key]. */
  value?: (row: T) => string | number | null | undefined;
  /** Custom cell (links, badges); defaults to the value. */
  render?: (row: T) => React.ReactNode;
  align?: "left" | "right";
};

export type DataTableProps<T> = {
  columns: DataTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  pageSize?: number;
  emptyLabel?: string;
  csvFilename?: string;
  /** Custom export (defaults to the CSV of the columns). */
  onExportCsv?: (rows: T[]) => void;
  /** Whole-row click (e.g. navigate to the detail page). */
  onRowClick?: (row: T) => void;
};

function cellValue<T>(col: DataTableColumn<T>, row: T): string | number | null | undefined {
  if (col.value) return col.value(row);
  const v = (row as Record<string, unknown>)[col.key];
  if (typeof v === "number" || typeof v === "string" || v == null) {
    return v as string | number | null | undefined;
  }
  return String(v);
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  pageSize = 20,
  emptyLabel = "No rows.",
  csvFilename = "export.csv",
  onExportCsv,
  onRowClick,
}: DataTableProps<T>) {
  const [sortKey, setSortKey] = useState<string>(columns[0]?.key ?? "");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(0);

  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sortKey);
    if (!col) return rows;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = cellValue(col, a);
      const bv = cellValue(col, b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "string" || typeof bv === "string") {
        return String(av).localeCompare(String(bv)) * dir;
      }
      return (av - bv) * dir;
    });
  }, [rows, columns, sortKey, sortDir]);

  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = sorted.slice(current * pageSize, (current + 1) * pageSize);

  const toggleSort = (key: string) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const exportCsv = () => {
    if (onExportCsv) {
      onExportCsv(rows);
      return;
    }
    const matrix: (string | number | null | undefined)[][] = [
      columns.map((c) => c.header),
      ...sorted.map((row) => columns.map((c) => cellValue(c, row))),
    ];
    downloadCsvFile(toCsvMatrix(matrix), csvFilename);
  };

  const cell: React.CSSProperties = {
    padding: "10px 14px",
    textAlign: "left",
    fontSize: "var(--boop-font-size)",
    color: "var(--boop-fg-soft)",
  };
  const numericCell: React.CSSProperties = { ...cell, textAlign: "right" };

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
          onClick={exportCsv}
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
          // hidden on the container clips the rounded corners;
          // the responsive layer adds overflow-x below 900px so a
          // dense table scrolls inside its own box instead of
          // pushing the page sideways.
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
                    ...(c.align === "right" ? numericCell : cell),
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
            {visible.map((row) => (
              <tr
                key={rowKey(row)}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                style={
                  onRowClick
                    ? { cursor: "pointer" }
                    : undefined
                }
                onMouseEnter={
                  onRowClick
                    ? (e) => {
                        (e.currentTarget as HTMLElement).style.background =
                          "var(--boop-surface-hover)";
                      }
                    : undefined
                }
                onMouseLeave={
                  onRowClick
                    ? (e) => {
                        (e.currentTarget as HTMLElement).style.background =
                          "transparent";
                      }
                    : undefined
                }
              >
                {columns.map((c) => (
                  <td
                    key={c.key}
                    style={{
                      ...(c.align === "right" ? numericCell : cell),
                      borderBottom: "1px solid var(--boop-border-soft)",
                    }}
                  >
                    {c.render ? c.render(row) : (cellValue(c, row) ?? "—")}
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
                  {emptyLabel}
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
