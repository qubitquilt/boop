import { Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminRunsResponse, AdminTenantEntry } from "@boop/api-client/admin";
import { adminRunsList, listAdminTenants } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { RunsFilters } from "./runs-filters";
import { RunsTable } from "./runs-table";

// BOOP-133: the global runs list — every run from every
// tenant over BOOP-132's endpoints. Filters ride the URL
// query string (the audit-page precedent) so a filtered view
// is shareable; the fetch is server-side, the table client-side.

export const dynamic = "force-dynamic";

export default async function RunsPage(
  props: {
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
  }
) {
  const searchParams = await props.searchParams;
  const sp = searchParams ?? {};
  const pick = (key: string): string | undefined =>
    typeof sp[key] === "string" ? (sp[key] as string) : undefined;

  const params = new URLSearchParams();
  for (const key of ["tenant", "owner", "repo", "status", "from", "to"] as const) {
    const v = pick(key);
    if (v) params.set(key, v);
  }
  params.set("limit", "200");

  const api = await adminApi();
  let data: AdminRunsResponse | null = null;
  let error: string | null = null;
  try {
    data = await adminRunsList(api, params.toString());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // The tenant picker degrades to hidden when the tenants
  // list fails — the runs table is the page's job.
  let tenants: AdminTenantEntry[] = [];
  try {
    tenants = (await listAdminTenants(api)).tenants;
  } catch {
    // picker stays empty
  }

  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        // Full-bleed like the tenant runs view: the sidebar anchors the
        // left edge, so a centered 1280px column left a dead gap and
        // pinched the table at wide viewports.
        margin: 0,
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
      }}
    >
      <RunsFilters
        status={pick("status") ?? ""}
        tenant={pick("tenant") ?? ""}
        owner={pick("owner") ?? ""}
        repo={pick("repo") ?? ""}
        from={pick("from") ?? ""}
        to={pick("to") ?? ""}
        tenants={tenants}
      />
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Runs"
            subtitle={error ? `Failed to load: ${error}` : `${data?.runs.length ?? 0} runs`}
          />
        }
      >
        <RunsTable runs={data?.runs ?? []} />
      </Surface>
    </div>
  );
}
