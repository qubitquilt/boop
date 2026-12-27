"use client";

import {
  Alert,
  AlertDescription,
  DataTable,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type { AdminTenantMembersResponse } from "@boop/api-client/admin-tenant";
import { useApiData } from "../../../lib/use-api-data";

type Member = AdminTenantMembersResponse["members"][number];

export function MembersTab({ tenantId }: { tenantId: string }) {
  const members = useApiData<AdminTenantMembersResponse>(
    `/api/admin/tenants/${encodeURIComponent(tenantId)}/members`,
  );
  return (
    <Surface
      header={
        <SurfaceHeaderTitle
          title="Members"
          subtitle="Tenant members on this workspace"
        />
      }
    >
      {members.error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{members.error}</AlertDescription>
        </Alert>
      ) : !members.data ? (
        <Skeleton className="h-36 w-full" />
      ) : (
        <DataTable<Member>
          columns={[
            { key: "github_login", header: "Login" },
            { key: "user_id", header: "GitHub ID", align: "right" },
            { key: "role", header: "Role" },
            {
              key: "created_at",
              header: "Joined",
              value: (m) => m.created_at?.slice(0, 10) ?? "—",
            },
            {
              key: "last_seen_at",
              header: "Last seen",
              value: (m) => m.last_seen_at?.slice(0, 16).replace("T", " ") ?? "—",
            },
          ]}
          rows={members.data?.members ?? []}
          rowKey={(m) => String(m.user_id)}
          emptyLabel="No members."
          csvFilename={`members-${tenantId}.csv`}
        />
      )}
    </Surface>
  );
}
