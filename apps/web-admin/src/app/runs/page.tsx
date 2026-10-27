import type { AdminRunsResponse, AdminTenantEntry } from "@boop/api-client/admin";
import { adminRunsList, listAdminTenants } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { RunsView } from "./runs-view";


// Static page title. The page renders as "Runs" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Runs" };

// BOOP-133: the global runs list — every run from every
// tenant over BOOP-132's endpoints. Filters ride the URL
// query string (the audit-page precedent) so a filtered view
// is shareable; the fetch is server-side, the table client-side.

export const dynamic = "force-dynamic";

/** How many rows the page asks for. The KPI strip's "of N fetched" reads it. */
const LIMIT = 200;

export default async function RunsPage(
  props: {
    searchParams?: Promise<Record<string, string | string[] | undefined>>;
  },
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
  params.set("limit", String(LIMIT));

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
    <RunsView
      runs={data?.runs ?? []}
      tenants={tenants}
      limit={LIMIT}
      error={error}
      filters={{
        status: pick("status") ?? "",
        tenant: pick("tenant") ?? "",
        owner: pick("owner") ?? "",
        repo: pick("repo") ?? "",
        from: pick("from") ?? "",
        to: pick("to") ?? "",
      }}
    />
  );
}
