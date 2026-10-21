"use client";

import { DataTable, Surface, SurfaceHeaderTitle } from "@boop/ui";
import type { AdminTenantReposResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

// BOOP-43: the repos tab (read-only admin mirror; writes
// go through the onboard endpoint which lands in the danger
// zone's follow-ups).

type Repo = AdminTenantReposResponse["repos"][number];

export function ReposTab({ tenantId }: { tenantId: string }) {
  const repos = useApiData<AdminTenantReposResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/repos`,
  );
  if (repos.error) {
    return (
      <p
        style={{
          color: "var(--boop-blocking)",
          fontSize: "var(--boop-font-size-sm)",
        }}
      >
        {repos.error}
      </p>
    );
  }
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Repositories"
          subtitle="Repos this tenant has onboarded"
        />
      }
      padding={0}
    >
      <DataTable<Repo>
        columns={[
          { key: "owner", header: "Owner" },
          { key: "name", header: "Repo" },
          { key: "default_branch", header: "Branch" },
          { key: "onboarding_state", header: "Onboarding" },
          { key: "pvc_name", header: "PVC" },
          { key: "lease_name", header: "Lease" },
        ]}
        rows={repos.data?.repos ?? []}
        rowKey={(r) => `${r.owner}/${r.name}`}
        emptyLabel="No repos onboarded."
        csvFilename={`repos-${tenantId}.csv`}
      />
    </Surface>
  );
}
