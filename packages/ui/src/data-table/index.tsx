"use client";

// BOOP-36 D7: the generic sortable table primitive. The
// tenants list (AdminTenantEntry), the metrics leaderboard
// (TenantRollup), the audit page, and the billing page all
// render plan- or entry-shaped rows — none of them are
// cost-shaped, so they share this instead of bending
// CostTable (which stays for the run-level cost reports).

import { useMemo, useState } from "react";
import { toCsvMatrix, downloadCsvFile } from "../csv";
import { Tag, TagFilter } from "../tag";

export type DataTableColumn<T> = {
  key: string;
  header: string;
  /** Sort + CSV value; defaults to row[key]. */
  value?: (row: T) => string | number | null | undefined;
  /** Custom cell (links, badges); defaults to the value. */
  render?: (row: T) => React.ReactNode;
  align?: "left" | "right";
  /**
   * BOOP-128: the column is a filter dimension, not a rendered
   * cell — no header, no cells; its distinct values drive a tag
   * filter bar above the table. The CSV export keeps emitting
   * the underlying value: the export is the full record, the
   * table is the view.
   */
  asFilter?: boolean;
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
  /**
   * Column the table opens sorted by. Defaults to the first column.
   * The runs list wants newest-first (`started_at` desc), which a
   * keyset feed cannot express through column order alone.
   */
  defaultSortKey?: string;
  /** Initial direction for `defaultSortKey`. Defaults to "asc". */
  defaultSortDir?: "asc" | "desc";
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
  defaultSortKey,
  defaultSortDir = "asc",
}: DataTableProps<T>) {
  const [sortKey, setSortKey] = useState<string>(defaultSortKey ?? columns[0]?.key ?? "");
  const [sortDir, setSortDir] = useState<"asc" | "desc">(defaultSortDir);
  const [page, setPage] = useState(0);
  // BOOP-128: one selection set per filter dimension; a missing
  // or empty entry means "no filter on that dimension".
  const [filters, setFilters] = useState<Record<string, string[]>>({});

  const filterColumns = columns.filter((c) => c.asFilter);
  const tableColumns = columns.filter((c) => !c.asFilter);

  const filtered = useMemo(() => {
    const active = Object.entries(filters).filter(([, sel]) => sel.length > 0);
    if (active.length === 0) return rows;
    return rows.filter((row) =>
      active.every(([key, sel]) => {
        const col = columns.find((c) => c.key === key);
        if (!col) return true;
        const v = cellValue(col, row);
        return v != null && sel.includes(String(v));
      }),
    );
  }, [rows, columns, filters]);

  const sorted = useMemo(() => {
    const col = columns.find((c) => c.key === sortKey);
    if (!col) return filtered;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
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
  }, [filtered, columns, sortKey, sortDir]);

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

  const setFilter = (key: string, next: string[]) => {
    setFilters((f) => ({ ...f, [key]: next }));
    setPage(0);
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
      {filterColumns.map((col) => {
        const counts: Record<string, number> = {};
        for (const row of rows) {
          const v = cellValue(col, row);
          if (v == null) continue;
          const k = String(v);
          counts[k] = (counts[k] || 0) + 1;
        }
        const values = Object.keys(counts).sort((a, b) =>
          counts[b] - counts[a] || a.localeCompare(b),
        );
        if (values.length <= 1) {
          // One distinct value cannot filter anything, but the
          // dimension's value must stay VISIBLE — a run with one
          // lens still ran that lens, and hiding it would erase
          // information the column used to carry.
          return (
            <div
              key={col.key}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--boop-spacing-sm)",
                marginBottom: "var(--boop-spacing-sm)",
              }}
            >
              <span
                style={{
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  textTransform: "uppercase",
                  letterSpacing: "0.07em",
                }}
              >
                {col.header}
              </span>
              <Tag value={values[0] ?? ""} count={counts[values[0]]} />
            </div>
          );
        }
        return (
          <div
            key={col.key}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--boop-spacing-sm)",
              marginBottom: "var(--boop-spacing-sm)",
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                color: "var(--boop-fg-muted)",
                fontSize: "var(--boop-font-size-2xs)",
                textTransform: "uppercase",
                letterSpacing: "0.07em",
              }}
            >
              {col.header}
            </span>
            <TagFilter
              values={values}
              selected={filters[col.key] || []}
              counts={counts}
              onChange={(next) => setFilter(col.key, next)}
            />
          </div>
        );
      })}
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
              {tableColumns.map((c) => (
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
                {tableColumns.map((c) => (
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
                  colSpan={tableColumns.length}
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
