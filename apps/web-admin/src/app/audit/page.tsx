import { DataTable } from "@boop/ui";
import type { PlatformAuditResponse } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { AuditTable } from "./audit-table";

// BOOP-287c: the platform audit page. Filters ride
// searchParams (a plain GET form → server rerender); the
// table + CSV export are the client DataTable.

export const dynamic = "force-dynamic";

export default async function AuditPage(
  props: {
    searchParams?: Promise<{ actor?: string; action?: string; target?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const sp = searchParams ?? {};
  const params = new URLSearchParams();
  if (sp.actor) params.set("actor", sp.actor);
  if (sp.action) params.set("action", sp.action);
  if (sp.target) params.set("target_id", sp.target);
  params.set("limit", "200");
  let data: PlatformAuditResponse | null = null;
  let error: string | null = null;
  try {
    data = await (await adminApi()).adminAudit(params.toString());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Platform audit</h1>
      <form method="GET" style={{ display: "flex", gap: 8, marginBottom: "1rem", flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: "var(--boop-font-size-sm)" }}>Actor contains</span>
          <input name="actor" defaultValue={sp.actor ?? ""} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: "var(--boop-font-size-sm)" }}>Action (exact)</span>
          <input name="action" defaultValue={sp.action ?? ""} placeholder="flag.update" />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontSize: "var(--boop-font-size-sm)" }}>Target id</span>
          <input name="target" defaultValue={sp.target ?? ""} />
        </label>
        <button type="submit">Filter</button>
      </form>
      {error ? <p style={{ color: "var(--boop-accent-bad)" }}>{error}</p> : <AuditTable events={data?.events ?? []} />}
    </div>
  );
}
