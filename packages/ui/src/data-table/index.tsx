"use client";

// BOOP-36 D7: the generic sortable table primitive. The
// tenants list (AdminTenantEntry), the metrics leaderboard
// (TenantRollup), the audit page, and the billing page all
// render plan- or entry-shaped rows — none of them are
// cost-shaped, so they share this instead of bending
// CostTable (which stays for the run-level cost reports).
//
// The table is full-bleed inside the card that holds it: the card is
// the only frame around it, and the rows carry the surface inset
// themselves. `Bleed` cancels the Surface's own padding, so a caller
// does not have to remember to switch the Surface's padding off.

import { useMemo, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { toCsvMatrix, downloadCsvFile } from "../csv";
import { Tag, TagFilter } from "../tag";
import { Bleed } from "../bleed";
import { cn } from "../lib/utils";
import { rowActivationProps } from "../lib/row-activation";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Skeleton } from "../components/ui/skeleton";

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
   * Marks a row as the selected one — a split view's table, where a
   * panel beside the table shows what the selected row is.
   */
  isRowSelected?: (row: T) => boolean;
  /**
   * Column the table opens sorted by. Defaults to the first column.
   * The runs list wants newest-first (`started_at` desc), which a
   * keyset feed cannot express through column order alone.
   */
  defaultSortKey?: string;
  /** Initial direction for `defaultSortKey`. Defaults to "asc". */
  defaultSortDir?: "asc" | "desc";
  /**
   * Render skeleton rows inside the table frame while rows load, so a
   * fetch does not swap the table for an empty-state message (#843).
   * When rows are already present (e.g. `useApiData` keeping data across
   * a reload), the existing rows stay visible behind `aria-busy`.
   */
  loading?: boolean;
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
  isRowSelected,
  defaultSortKey,
  defaultSortDir = "asc",
  loading = false,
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

  // Skeletons are the initial-load state only. A reload that keeps
  // previous data must not blank populated rows for five skeleton ticks.
  const showSkeleton = loading && rows.length === 0;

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

  // The cell classes. `numeric` right-aligns so the digits line up
  // under the header — the mono font in the cells does the rest.
  // The inset is the card's own: the table breaks out of the
  // Surface's padding and carries the inset itself, so the text
  // lines up with the header above it and the card is the only
  // frame around the data.
  const cell = "px-inset py-2.5 text-left text-[length:var(--boop-font-size)] text-muted-foreground";
  const numericCell =
    "px-inset py-2.5 text-right text-[length:var(--boop-font-size)] text-muted-foreground";
  const head =
    "h-10 px-inset text-[length:var(--boop-font-size-2xs)] font-medium uppercase tracking-[0.07em] text-muted-foreground";

  return (
    <Bleed>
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
        const label = (
          <span className="text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-[0.07em] text-muted-foreground">
            {col.header}
          </span>
        );
        if (values.length <= 1) {
          // One distinct value cannot filter anything, but the
          // dimension's value must stay VISIBLE — a run with one
          // lens still ran that lens, and hiding it would erase
          // information the column used to carry.
          return (
            <div
              key={col.key}
              className="mb-2 flex flex-wrap items-center gap-2 px-inset"
            >
              {label}
              <Tag value={values[0] ?? ""} count={counts[values[0]]} />
            </div>
          );
        }
        return (
          <div key={col.key} className="mb-2 flex flex-wrap items-center gap-2 px-inset">
            {label}
            <TagFilter
              values={values}
              selected={filters[col.key] || []}
              counts={counts}
              onChange={(next) => setFilter(col.key, next)}
            />
          </div>
        );
      })}
      {/* The export button is the table's toolbar: inside the card's
          frame, on the table's own inset, above the header row it
          belongs to. It used to float outside the table's border,
          hard against the card's edge. */}
      <div className="flex justify-end px-inset py-2">
        <button
          type="button"
          onClick={exportCsv}
          data-boop-touch=""
          className="cursor-pointer rounded-sm border border-input px-2.5 py-1 text-[length:var(--boop-font-size-xs)] text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
        >
          Export CSV
        </button>
      </div>
      <div data-boop-scroll-x className="overflow-x-auto">
        <Table
          className="w-full text-[length:var(--boop-font-size)]"
          aria-busy={loading || undefined}
        >
          <TableHeader>
            <TableRow className="bg-muted hover:bg-muted">
              {tableColumns.map((c) => (
                <TableHead
                  key={c.key}
                  onClick={() => toggleSort(c.key)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleSort(c.key);
                    }
                  }}
                  tabIndex={0}
                  title={`Sort by ${c.header}`}
                  aria-sort={
                    sortKey === c.key
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : undefined
                  }
                  className={cn(
                    head,
                    c.align === "right" ? "text-right" : "text-left",
                    "cursor-pointer select-none rounded-sm transition-colors",
                    "hover:text-foreground active:text-foreground",
                    // The ring is drawn inside the cell: the table
                    // scrolls inside its own container, and the ring
                    // around the first column was clipped by that
                    // container's edge, leaving the focused header
                    // with no visible indicator (BOOP-495).
                    "focus-visible:inset-ring-3 focus-visible:inset-ring-ring focus-visible:outline-none",
                  )}
                >
                  {/* An icon-only column (the row actions) has no header
                      text; the column key names it for screen readers —
                      BOOP-478, the empty-table-header axe rule. */}
                  <span className="inline-flex items-center gap-1">
                    {c.header ? c.header : <span className="sr-only">{c.key}</span>}
                    {sortKey === c.key ? (
                      sortDir === "asc" ? (
                        <ChevronUpIcon aria-hidden className="size-3.5" />
                      ) : (
                        <ChevronDownIcon aria-hidden className="size-3.5" />
                      )
                    ) : null}
                  </span>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody data-testid={showSkeleton ? "data-table-loading" : undefined}>
            {showSkeleton
              ? Array.from({ length: 5 }, (_, index) => (
                  <TableRow key={`loading-${index}`}>
                    {tableColumns.map((c) => (
                      <TableCell
                        key={c.key}
                        className={cn(c.align === "right" ? numericCell : cell)}
                      >
                        <Skeleton className="h-4 w-4/5" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              : visible.map((row) => (
                  <TableRow
                    key={rowKey(row)}
                    onClick={onRowClick ? () => onRowClick(row) : undefined}
                    // A click-only row is invisible to the keyboard: the
                    // split view's core action ("click a row to inspect it")
                    // was mouse-only. Enter and Space activate the row, and
                    // the row joins the tab order only when it is clickable.
                    tabIndex={onRowClick ? 0 : undefined}
                    {...(onRowClick ? rowActivationProps(() => onRowClick(row)) : {})}
                    className={cn(
                      onRowClick &&
                        "cursor-pointer hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                      isRowSelected?.(row) && "bg-accent",
                    )}
                  >
                    {tableColumns.map((c) => (
                      <TableCell
                        key={c.key}
                        className={cn(c.align === "right" ? numericCell : cell)}
                      >
                        {c.render ? c.render(row) : (cellValue(c, row) ?? "—")}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
            {!loading && visible.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={tableColumns.length}
                  className="px-inset py-5 text-center text-text-faint"
                >
                  {emptyLabel}
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
      {pages > 1 ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-inset pb-3 text-[length:var(--boop-font-size-xs)] text-muted-foreground">
          <button
            type="button"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
            data-boop-touch=""
            className="cursor-pointer rounded-sm border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default disabled:opacity-40"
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
            data-boop-touch=""
            className="cursor-pointer rounded-sm border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default disabled:opacity-40"
          >
            Next
          </button>
        </div>
      ) : null}
    </Bleed>
  );
}
