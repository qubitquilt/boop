import type { components } from "@boop/api-client/types.gen";

/**
 * The audit log's CSV export (BOOP-41). Kept apart from the view
 * (BOOP-479 review F2): the two helpers depend on neither the filter
 * state nor the paging state, so an export change is found here
 * rather than in the middle of the page's rendering.
 */

export type AuditEvent = components["schemas"]["LegacyAuditEvent"];

function auditToCsv(events: AuditEvent[]): string {
  const esc = (v: string) =>
    /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const header = "id,occurred_at,action,actor,target_id,details";
  const body = events
    .map((ev) =>
      [
        String(ev.ID),
        ev.OccurredAt,
        ev.Action,
        ev.Actor,
        ev.TargetID,
        ev.Details ?? "",
      ]
        .map(esc)
        .join(","),
    )
    .join("\n");
  return `${header}\n${body}`;
}

/** downloadAuditCsv writes the given events to a CSV file in the browser. */
export function downloadAuditCsv(events: AuditEvent[], filename: string): void {
  const blob = new Blob([auditToCsv(events)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
