import { toCsvMatrix } from "@boop/ui";
import type { components } from "@boop/api-client/types.gen";

/**
 * The audit log's CSV serializer (BOOP-41, #843). Pure: it depends on
 * neither the filter state nor the paging state, and it touches no
 * DOM, so a later export change is found here (BOOP-479 review:
 * cohesion). RFC 4180 quoting lives in `@boop/ui`'s `toCsvMatrix`,
 * shared with the other CSV writers. The browser download stays with
 * the view that owns the click.
 */

export type AuditEvent = components["schemas"]["LegacyAuditEvent"];

export function auditToCsv(events: AuditEvent[]): string {
  return toCsvMatrix([
    ["id", "occurred_at", "action", "actor", "target_id", "details"],
    ...events.map((ev) => [
      String(ev.ID),
      ev.OccurredAt,
      ev.Action,
      ev.Actor,
      ev.TargetID,
      ev.Details ?? "",
    ]),
  ]);
}
