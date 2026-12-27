import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { ServerApiError, serverGet, serverGetTyped } from "@/lib/server-api";
import { fmtUSD } from "@/lib/client-api";
import type { MeTenantsResponse, TenantKpi, TenantSummary } from "@boop/api-client/tenant";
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
 * strip). The Settings section is gated server-side: the
 * settings layout re-checks the role.
 *
 * Review B2/F3: the role comes from the LIVE
 * /api/me/tenants (60s-cached, BOOP-78), not the
 * mint-time claim snapshot. Auth answers render an honest
 * notFound on the shell: the summary read's 401/403/404
 * and the membership read's 401/403. Every other failure
 * rethrows into the app error boundary rather than
 * folding into not-a-member (BOOP-474). A 404 from the
 * membership read is a missing route, i.e. a receiver
 * fault, and takes the error boundary.
 */

/**
 * The shell's live membership list. Status drives the outcome, and it
 * follows the same rule as the summary read: 200 answers the list,
 * 401/403 is an auth answer the layout renders as notFound(), and every
 * other status throws into the app error boundary.
 *
 * The list itself only feeds the workspace switcher and the display
 * role, so dropping it would not have to hide the page. A 401/403 is
 * different: it says the session the summary read just accepted is not
 * valid (or the two reads disagree about the same cookie), so the shell
 * fails closed to notFound instead of rendering a member-shaped page on
 * an auth answer. That tradeoff is deliberate (BOOP-474, exit
 * criterion): a transient 401/403 hides the workspace until the reader
 * retries or signs in again.
 */
async function fetchMembershipsForShell(): Promise<
  MeTenantsResponse["tenants"]
> {
  const { status, body } =
    await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  if (status === 200 && body) {
    // The receiver always sends `tenants` as an array (empty for a user
    // with no memberships). A 200 without one is a malformed answer, not
    // an empty list, so it takes the error boundary like any other
    // receiver fault rather than rendering a member-shaped shell.
    if (!Array.isArray(body.tenants)) {
      throw new Error("membership response is missing tenants");
    }
    return body.tenants;
  }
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
  let kpis: TenantKpi | null = null;
  const kpisPromise = serverGet<TenantKpi>(
    `/api/tenants/${encodeURIComponent(slug)}/kpis`,
  ).catch(() => null);
  try {
    [summary, memberships, kpis] = await Promise.all([
      serverGet<TenantSummary>(`/api/tenants/${encodeURIComponent(slug)}`),
      fetchMembershipsForShell(),
      kpisPromise,
    ]);
  } catch (err) {
    // BOOP-474: 401/403/404 are answers, not faults: an auth answer
    // (the middleware normally redirects an expired session, so this is
    // the rare mid-render case) or an unknown tenant. They keep the
    // notFound() contract. Everything else (a receiver 5xx, a store
    // fault, fetchMembershipsForShell's own rethrow) goes to the app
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
  // A 200 list that omits the slug is a stale cache row (the endpoint is
  // cached for 60s, BOOP-78), not an auth answer: the summary read and
  // the receiver's RBAC already admitted this caller, so show the lowest
  // display role. Authorization never rides on this value: the settings
  // layout re-reads the live role and every endpoint checks membership.
  const role =
    memberships.find((tenant) => tenant.id === slug)?.role ?? "member";

  const monthlyUsagePct =
    kpis != null && kpis.monthly_budget_usd > 0
      ? Math.max(0, Math.min(1, kpis.cost_this_month / kpis.monthly_budget_usd))
      : undefined;
  const monthlyUsageDetail =
    kpis != null && kpis.monthly_budget_usd > 0
      ? `${fmtUSD(kpis.cost_this_month)} of ${fmtUSD(kpis.monthly_budget_usd)}`
      : undefined;

  return (
    <TenantShell
      slug={slug}
      workspaceName={summary?.display_name ?? slug}
      workspaceSubtitle={
        summary?.paused
          ? "Paused"
          : role === "admin"
            ? "Workspace admin"
            : "Member"
      }
      currentRole={role}
      workspaces={memberships}
      monthlyUsagePct={monthlyUsagePct}
      monthlyUsageDetail={monthlyUsageDetail}
      user={{
        initials: "ME",
        name: "You",
        subtitle: role,
      }}
    >
      <TenantTopbar />
      {/* overflow-auto, not overflow-hidden: the pane scrolls vertically
          AND any table that outgrows it scrolls horizontally inside the
          pane, so a wide table stays reachable instead of clipped. */}
      <div className="min-h-0 flex-1 overflow-auto bg-background [-webkit-overflow-scrolling:touch]">
        {props.children}
      </div>
    </TenantShell>
  );
}
