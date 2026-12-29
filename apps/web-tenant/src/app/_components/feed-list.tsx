"use client";

import type { ReactNode, ThHTMLAttributes } from "react";
import {
  Bleed,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from "@boop/ui";
import { rowActivationProps } from "@boop/ui/lib/row-activation";

// The feed contract fixes the layout switch at 900px. CSS variables cannot
// be used in media query conditions.
const mobileLayout = "flex flex-col gap-2 min-[900px]:hidden"; // ds-allow-hardcode: fixed breakpoint
const desktopLayout = "hidden min-[900px]:block"; // ds-allow-hardcode: fixed breakpoint

export type FeedLayout = "mobile" | "desktop";

export type FeedColumn<T> = {
  key: string;
  header: ReactNode;
  /** Plain label for the mobile card when the header is interactive. */
  label?: string;
  render: (row: T, index: number, layout: FeedLayout) => ReactNode;
  className?: string;
  headerClassName?: string;
  headerProps?: ThHTMLAttributes<HTMLTableCellElement>;
};

/** One set of columns supplies both the title-first card and table cells. */
export function FeedList<T>({
  rows,
  rowKey,
  columns,
  tableClassName,
  titleKey,
  onRowClick,
  clickableDesktop = true,
  cardRole = "button",
  emptyLabel = "No rows.",
}: {
  rows: T[];
  rowKey: (row: T) => string;
  columns: FeedColumn<T>[];
  tableClassName?: string;
  /** Choose the card title without changing desktop column order. */
  titleKey?: string;
  onRowClick?: (row: T) => void;
  clickableDesktop?: boolean;
  cardRole?: "button" | "link";
  emptyLabel?: string;
}) {
  const title = columns.find((column) => column.key === titleKey) ?? columns[0];
  const fields = columns.filter((column) => column !== title);

  return (
    <>
      <div data-feed-layout="mobile" className={mobileLayout}>
        {rows.map((row, index) => (
          <Card
            key={rowKey(row)}
            data-feed-row={rowKey(row)}
            data-boop-touch={onRowClick ? "" : undefined}
            role={onRowClick ? cardRole : undefined}
            tabIndex={onRowClick ? 0 : undefined}
            className={cn(
              "gap-2.5 py-3.5",
              onRowClick && "cursor-pointer focus-visible:outline-2 focus-visible:outline-ring",
            )}
            onClick={
              onRowClick
                ? (event) => {
                    if ((event.target as HTMLElement).closest("a, button, input, select, textarea")) return;
                    onRowClick(row);
                  }
                : undefined
            }
            {...(onRowClick
              ? rowActivationProps(() => onRowClick(row), {
                  space: cardRole !== "link",
                })
              : {})}
          >
            <CardHeader>
              <CardTitle
                data-feed-title
                data-feed-field={title?.key}
                className="min-w-0 break-words text-sm leading-snug"
              >
                {title?.render(row, index, "mobile")}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="flex min-w-0 flex-col gap-2 text-sm">
                {fields.map((field) => (
                  <div key={field.key} className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                    <dt className="text-muted-foreground">{field.label ?? field.header}</dt>
                    <dd data-feed-field={field.key} className="min-w-0 break-words">
                      {field.render(row, index, "mobile")}
                    </dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>
        ))}
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">{emptyLabel}</p> : null}
      </div>
      <div data-feed-layout="desktop" className={desktopLayout}>
        <Bleed>
          <Table className={tableClassName}>
            <TableHeader>
              <TableRow>
                {columns.map((column) => (
                  <TableHead key={column.key} className={column.headerClassName} {...column.headerProps}>
                    {column.header}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, index) => (
                <TableRow
                  key={rowKey(row)}
                  data-feed-row={rowKey(row)}
                  onClick={onRowClick && clickableDesktop ? () => onRowClick(row) : undefined}
                  tabIndex={onRowClick && clickableDesktop ? 0 : undefined}
                  className={
                    onRowClick && clickableDesktop
                      ? "cursor-pointer hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      : undefined
                  }
                  {...(onRowClick && clickableDesktop ? rowActivationProps(() => onRowClick(row)) : {})}
                >
                  {columns.map((column) => (
                    <TableCell
                      key={column.key}
                      data-feed-field={column.key}
                      data-feed-title={column === title ? "" : undefined}
                      className={column.className}
                    >
                      {column.render(row, index, "desktop")}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={columns.length} className="px-inset py-5 text-center text-muted-foreground">
                    {emptyLabel}
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </Bleed>
      </div>
    </>
  );
}
