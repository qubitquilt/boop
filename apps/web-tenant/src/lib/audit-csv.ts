import type { components } from "@boop/api-client/types.gen";

/**
 * The audit log's CSV serializer (BOOP-41). Pure: it depends on
 * neither the filter state nor the paging state, and it touches no
 * DOM, so a later export change is found here (BOOP-479 review:
 * cohesion). The browser download stays with the view that owns the
 * click.
 */

export type AuditEvent = components["schemas"]["LegacyAuditEvent"];

export function auditToCsv(events: AuditEvent[]): string {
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
