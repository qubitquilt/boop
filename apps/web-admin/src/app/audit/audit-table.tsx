"use client";

import { useState } from "react";
import { DataTable, downloadCsvFile, toCsvMatrix } from "@boop/ui";
import type { components } from "@boop/api-client";

// The platform audit table + CSV export (BOOP-44). Actor, action, and
// target_type ride the DataTable tag filters (BOOP-128) instead of
// repeating down three narrow columns; the raw details blob gets a
// viewer rather than a truncated string.

type Event = components["schemas"]["PlatformAuditEvent"];

function detailsText(e: Event): string {
  if (e.details == null) return "";
  return typeof e.details === "string" ? e.details : JSON.stringify(e.details, null, 2);
}

// DetailsCell keeps the row compact until the reader wants the blob.
function DetailsCell({ event }: { event: Event }) {
  const [open, setOpen] = useState(false);
  const full = detailsText(event);
  if (!full) return <span className="text-muted-foreground">—</span>;
  const oneLine = full.replace(/\s+/g, " ");
  return (
    <div className="flex max-w-[420px] flex-col gap-1">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="cursor-pointer overflow-hidden border-0 bg-transparent p-0 text-left font-mono text-xs text-ellipsis whitespace-nowrap text-muted-foreground hover:text-foreground"
        title={open ? "Hide details" : "Show details"}
      >
        {open ? "▾ " : "▸ "}
        {oneLine.slice(0, 60)}
        {oneLine.length > 60 ? "…" : ""}
      </button>
      {open ? (
        <pre
          className="m-0 max-h-[220px] overflow-auto rounded-sm border bg-muted p-2 text-xs"
        >
          {full}
        </pre>
      ) : null}
    </div>
  );
}

export function AuditTable({ events }: { events: Event[] }) {
  return (
    <DataTable<Event>
      columns={[
        {
          key: "occurred_at",
          header: "When",
          value: (e) => e.occurred_at?.replace("T", " ").slice(0, 19) ?? "—",
        },
        { key: "action", header: "Action", asFilter: true },
        { key: "actor", header: "Actor", asFilter: true },
        { key: "target_type", header: "Target type", asFilter: true },
        { key: "target_id", header: "Target" },
        {
          key: "details",
          header: "Details",
          value: (e) => {
            const s = detailsText(e);
            return s.length > 80 ? `${s.slice(0, 80)}…` : s;
          },
          render: (e) => <DetailsCell event={e} />,
        },
      ]}
      rows={events}
      rowKey={(e) => String(e.id)}
      emptyLabel="No audit events match the filters."
      csvFilename="platform-audit.csv"
      defaultSortKey="occurred_at"
      defaultSortDir="desc"
      onExportCsv={(rows) =>
        downloadCsvFile(
          toCsvMatrix([
            ["occurred_at", "action", "actor", "target_type", "target_id", "details"],
            ...rows.map((e) => [
              e.occurred_at ?? "",
              e.action ?? "",
              e.actor ?? "",
              e.target_type ?? "",
              e.target_id ?? "",
              typeof e.details === "string" ? e.details : JSON.stringify(e.details ?? ""),
            ]),
          ]),
          "platform-audit.csv",
        )
      }
    />
  );
}
