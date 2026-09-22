"use client";

import { DataTable, downloadCsvFile, toCsvMatrix } from "@boop/ui";
import type { components } from "@boop/api-client";

// BOOP-287c: the platform audit table + CSV export.

type Event = components["schemas"]["PlatformAuditEvent"];

export function AuditTable({ events }: { events: Event[] }) {
  return (
    <DataTable<Event>
      columns={[
        {
          key: "occurred_at",
          header: "When",
          value: (e) => e.occurred_at?.replace("T", " ").slice(0, 19) ?? "—",
        },
        { key: "action", header: "Action" },
        { key: "actor", header: "Actor" },
        { key: "target_type", header: "Target type" },
        { key: "target_id", header: "Target" },
        {
          key: "details",
          header: "Details",
          // The receiver passes valid-JSON details through as
          // an object; stringify for the cell + CSV.
          value: (e) => {
            if (e.details == null) return "—";
            const s = typeof e.details === "string" ? e.details : JSON.stringify(e.details);
            return s.length > 80 ? `${s.slice(0, 80)}…` : s;
          },
        },
      ]}
      rows={events}
      rowKey={(e) => String(e.id)}
      emptyLabel="No audit events match the filters."
      csvFilename="platform-audit.csv"
      onExportCsv={(rows) =>
        downloadCsvFile(
          toCsvMatrix([
            ["occurred_at", "action", "actor", "target_type", "target_id", "details"],
            ...rows.map((e) => [
              e.occurred_at ?? "", e.action ?? "", e.actor ?? "",
              e.target_type ?? "", e.target_id ?? "",
              typeof e.details === "string" ? e.details : JSON.stringify(e.details ?? ""),
            ]),
          ]),
          "platform-audit.csv",
        )
      }
    />
  );
}
