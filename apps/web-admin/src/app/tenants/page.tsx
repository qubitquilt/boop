import { listAdminTenants } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { TenantsTable } from "./tenants-table";

// BOOP-279c: the tenants list. Server component over
// GET /api/admin/tenants (the middleware has already proven
// the boop_admin_session cookie; the fetch forwards it to
// the receiver). Rows link through to /tenants/[id] (the
// BOOP-286 detail page); filters + bulk actions land with
// BOOP-287.

export const dynamic = "force-dynamic";

export default async function TenantsPage() {
  let tenants: Awaited<ReturnType<typeof listAdminTenants>>["tenants"] = [];
  let error: string | null = null;
  try {
    const page = await listAdminTenants(await adminApi());
    tenants = page.tenants ?? [];
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <div style={{ padding: "1rem" }}>
      <h1 style={{ marginTop: 0 }}>Tenants</h1>
      {error ? (
        <p style={{ color: "var(--boop-accent-bad)" }}>Failed to load tenants: {error}</p>
      ) : (
        <TenantsTable tenants={tenants} />
      )}
    </div>
  );
}
