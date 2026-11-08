"use client";

import { useMemo, useState } from "react";
import {
  Bleed,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  downloadCsvFile,
  toCsvMatrix,
  type DataTableColumn,
} from "@boop/ui";
import { FeedList } from "./feed-list";

// Match the shared feed's fixed layout breakpoint.
const mobileSortClass = "flex min-w-0 flex-wrap items-center gap-2 min-[900px]:hidden"; // ds-allow-hardcode: fixed breakpoint

function cellValue<T>(column: DataTableColumn<T>, row: T): string | number | null | undefined {
  if (column.value) return column.value(row);
  const value = (row as Record<string, unknown>)[column.key];
  if (typeof value === "string" || typeof value === "number" || value == null) {
    return value as string | number | null | undefined;
  }
  return String(value);
}

/** DataTable's local sorting, pagination and CSV export over the responsive feed. */
export function SortableFeedList<T>({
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
  titleKey,
}: {
  columns: Omit<DataTableColumn<T>, "asFilter">[];
  rows: T[];
  rowKey: (row: T) => string;
  pageSize?: number;
  emptyLabel?: string;
  csvFilename?: string;
  onExportCsv?: (rows: T[]) => void;
  onRowClick?: (row: T) => void;
  defaultSortKey?: string;
  defaultSortDir?: "asc" | "desc";
  titleKey?: string;
}) {
  const [sortKey, setSortKey] = useState(defaultSortKey ?? columns[0]?.key ?? "");
  const [sortDir, setSortDir] = useState<"asc" | "desc">(defaultSortDir);
  const [page, setPage] = useState(0);

  const sorted = useMemo(() => {
    const column = columns.find((item) => item.key === sortKey);
    if (!column) return rows;
    const direction = sortDir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = cellValue(column, a);
      const bv = cellValue(column, b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "string" || typeof bv === "string") {
        return String(av).localeCompare(String(bv)) * direction;
      }
      return (av - bv) * direction;
    });
  }, [columns, rows, sortKey, sortDir]);

  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = sorted.slice(current * pageSize, (current + 1) * pageSize);

  function toggleSort(key: string) {
    if (key === sortKey) {
      setSortDir((direction) => (direction === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  }

  function exportCsv() {
    if (onExportCsv) {
      onExportCsv(rows);
      return;
    }
    downloadCsvFile(
      toCsvMatrix([
        columns.map((column) => column.header),
        ...sorted.map((row) => columns.map((column) => cellValue(column, row))),
      ]),
      csvFilename,
    );
  }

  return (
    <>
      <Bleed>
        <div className="flex flex-wrap items-center justify-between gap-2 px-inset py-2">
          <div className={mobileSortClass}>
            <Select
              value={sortKey}
              onValueChange={(key) => {
                setSortKey(key);
                setSortDir("asc");
              }}
            >
              <SelectTrigger aria-label="Sort by" className="w-auto min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {columns.map((column) => (
                  <SelectItem key={column.key} value={column.key}>
                    {column.header}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="secondary"
              size="sm"
              aria-label={`Sort direction: ${sortDir === "asc" ? "ascending" : "descending"}`}
              onClick={() => toggleSort(sortKey)}
            >
              {sortDir === "asc" ? "Ascending" : "Descending"}
            </Button>
          </div>
          <button
            type="button"
            onClick={exportCsv}
            className="ml-auto cursor-pointer rounded-sm border border-input px-2.5 py-1 text-[length:var(--boop-font-size-xs)] text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none"
          >
            Export CSV
          </button>
        </div>
      </Bleed>
      <FeedList
        rows={visible}
        rowKey={rowKey}
        onRowClick={onRowClick}
        emptyLabel={emptyLabel}
        titleKey={titleKey}
        tableClassName="w-full text-[length:var(--boop-font-size)]"
        columns={columns.map((column) => ({
          key: column.key,
          label: column.header,
          header: (
            <span className="inline-flex items-center gap-1">
              {column.header}
              {sortKey === column.key ? <span aria-hidden>{sortDir === "asc" ? "↑" : "↓"}</span> : null}
            </span>
          ),
          headerClassName: `h-10 px-inset text-[length:var(--boop-font-size-2xs)] font-medium uppercase tracking-[0.07em] text-muted-foreground cursor-pointer select-none hover:text-foreground active:text-foreground focus-visible:inset-ring-3 focus-visible:inset-ring-ring focus-visible:outline-none ${column.align === "right" ? "text-right" : "text-left"}`,
          headerProps: {
            onClick: () => toggleSort(column.key),
            onKeyDown: (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                toggleSort(column.key);
              }
            },
            tabIndex: 0,
            title: `Sort by ${column.header}`,
            "aria-sort": sortKey === column.key ? (sortDir === "asc" ? "ascending" : "descending") : undefined,
          },
          className: `px-inset py-2.5 text-[length:var(--boop-font-size)] text-muted-foreground ${column.align === "right" ? "text-right" : "text-left"}`,
          render: (row: T) => (column.render ? column.render(row) : (cellValue(column, row) ?? "-")),
        }))}
      />
      {pages > 1 ? (
        <Bleed>
          <div className="mt-2 flex items-center gap-2 px-inset text-[length:var(--boop-font-size-xs)] text-muted-foreground">
            <button
              type="button"
              disabled={current === 0}
              onClick={() => setPage(current - 1)}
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
              className="cursor-pointer rounded-sm border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground active:bg-accent/70 focus-visible:ring-3 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </Bleed>
      ) : null}
    </>
  );
}
