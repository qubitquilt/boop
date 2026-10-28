import { listAdminTenants } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { TenantsTable } from "./tenants-table";
import { Surface, SurfaceHeaderTitle } from "@boop/ui";


// Static page title. The page renders as "Tenants" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Tenants" };

// BOOP-36: the tenants list. Server component over
// GET /api/admin/tenants (the middleware has already proven
// the boop_admin_session cookie; the fetch forwards it to
// the receiver). Rows link through to /tenants/[id] (the
// BOOP-43 detail page); filters + bulk actions land with
// BOOP-44.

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
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1200,
      }}
    >
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Tenants"
            subtitle="All workspaces on this platform"
          />
        }
      >
        {error ? (
          <p
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            Failed to load tenants: {error}
          </p>
        ) : (
          <TenantsTable tenants={tenants} />
        )}
      </Surface>
    </div>
  );
}
