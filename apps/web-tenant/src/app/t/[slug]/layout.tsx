import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { serverGet, serverGetTyped } from "@/lib/server-api";
import type { MeTenantsResponse, TenantSummary } from "@boop/api-client/tenant";
import { TenantShell } from "../../_components/tenant-shell";
import { TenantTopbar } from "../../_components/tenant-topbar";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-37: the /t/[slug] segment shell. The slug IS the
 * tenant id (the receiver derives scope from the path
 * param), so every page takes it as its tenantId.
 *
 * The shell is the dark + purple AppShell: 234px sidebar
 * (workspace switcher + primary nav + Workspace section
 * + user row) + main pane with the topbar (breadcrumbs
 * strip). The Settings section is gated server-side — the
 * settings layout re-checks the role.
 *
 * Review B2/F3: the role comes from the LIVE
 * /api/me/tenants (60s-cached, BOOP-78), not the
 * mint-time claim snapshot. 401/403 is an auth answer
 * (honest notFound on the shell); other failures rethrow
 * into the error boundary rather than folding into
 * not-a-member.
 */

async function resolveMemberships(): Promise<MeTenantsResponse["tenants"]> {
  const { status, body } =
    await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  if (status === 200 && body) return body.tenants ?? [];
  if (status === 401 || status === 403) {
    return [];
  }
  throw new Error(`membership check failed with status ${status}`);
}

export default async function TenantLayout(props: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  let summary: TenantSummary | null = null;
  let memberships: MeTenantsResponse["tenants"] = [];
  try {
    [summary, memberships] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      resolveMemberships(),
    ]);
  } catch {
    notFound();
  }
  const role =
    memberships.find((tenant) => tenant.id === slug)?.role ?? "member";

  return (
    <TenantShell
      slug={slug}
      workspaceName={summary?.display_name ?? slug}
      workspaceSubtitle={role === "admin" ? "Workspace admin" : "Member"}
      currentRole={role}
      workspaces={memberships}
      user={{
        initials: "ME",
        name: "You",
        subtitle: role ?? "Member",
      }}
    >
      <TenantTopbar />
      <div
        style={{
          flex: 1,
          minHeight: 0,
          // auto, not hidden: the pane scrolls vertically AND any
          // table that outgrows it scrolls horizontally inside the
          // pane. overflow-x: hidden here would clip a table
          // instead of letting the reader reach its columns.
          overflow: "auto",
          background: "var(--boop-bg)",
          WebkitOverflowScrolling: "touch",
        }}
      >
        {props.children}
      </div>
    </TenantShell>
  );
}
