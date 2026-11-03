import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { ServerApiError, serverGet, serverGetTyped } from "@/lib/server-api";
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
 * mint-time claim snapshot. 401/403/404 is an auth or
 * "not found" answer (honest notFound on the shell);
 * every other failure rethrows into the app error
 * boundary rather than folding into not-a-member
 * (BOOP-474).
 */

/**
 * The shell's live membership list. Status drives the outcome, and it
 * follows the same rule as the summary read: 200 answers the list,
 * 401/403 is an auth answer the layout renders as notFound(), and every
 * other status throws into the app error boundary (BOOP-474 review).
 */
async function fetchMembershipsForShell(): Promise<
  MeTenantsResponse["tenants"]
> {
  const { status, body } =
    await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  if (status === 200 && body) return body.tenants ?? [];
  if (status === 401 || status === 403) {
    throw new ServerApiError(
      status,
      `membership check failed with status ${status}`,
    );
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
      fetchMembershipsForShell(),
    ]);
  } catch (err) {
    // BOOP-474: 401/403/404 are answers, not faults — an auth answer
    // (the middleware normally redirects an expired session, so this is
    // the rare mid-render case) or an unknown tenant. They keep the
    // notFound() contract. Everything else — a receiver 5xx, a store
    // fault, fetchMembershipsForShell's own rethrow — goes to the app
    // error boundary with its retry action instead of masquerading as
    // not-a-member.
    if (
      err instanceof ServerApiError &&
      (err.status === 401 || err.status === 403 || err.status === 404)
    ) {
      notFound();
    }
    throw err;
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
