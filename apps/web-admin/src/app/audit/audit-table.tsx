"use client";

import { useState } from "react";
import Link from "next/link";
import { DataTable, downloadCsvFile, toCsvMatrix } from "@boop/ui";
import type { components } from "@boop/api-client";

// The platform audit table + CSV export (BOOP-44). Actor, action, and
// target_type render as visible columns AND ride separate asFilter
// dimensions so TagFilter strips remain available without hiding the
// columns from the table body.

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
        { key: "action", header: "Action", value: (e) => e.action ?? "—" },
        { key: "actor", header: "Actor", value: (e) => e.actor ?? "—" },
        {
          key: "target_id",
          header: "Target",
          value: (e) => e.target_id ?? "—",
          render: (e) => {
            if (!e.target_id) return <span className="text-muted-foreground">—</span>;
            const href =
              e.target_type === "tenant"
                ? `/tenants/${encodeURIComponent(e.target_id)}`
                : e.target_type === "rerun"
                  ? `/runs/${encodeURIComponent(e.target_id)}`
                  : null;
            return href ? (
              <Link href={href} className="font-mono text-xs text-primary underline-offset-4 hover:underline">
                {e.target_id}
              </Link>
            ) : (
              <span className="font-mono text-xs text-foreground">{e.target_id}</span>
            );
          },
        },
        {
          key: "details",
          header: "Details",
          value: (e) => {
            const s = detailsText(e);
            return s.length > 80 ? `${s.slice(0, 80)}…` : s;
          },
          render: (e) => <DetailsCell event={e} />,
        },
        // Filter-only dimensions (TagFilter above the table). Separate
        // keys so DataTable does not strip the visible columns above.
        { key: "action_filter", header: "Action", asFilter: true, value: (e) => e.action ?? "" },
        { key: "actor_filter", header: "Actor", asFilter: true, value: (e) => e.actor ?? "" },
        {
          key: "target_type_filter",
          header: "Target type",
          asFilter: true,
          value: (e) => e.target_type ?? "",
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
