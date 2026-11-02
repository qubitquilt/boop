import type { ReactNode } from "react";
import Link from "next/link";
import { Alert, AlertDescription, AlertTitle, PageContainer } from "@boop/ui";
import { serverGetTyped } from "@/lib/server-api";
import type { MeTenantsResponse } from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { SettingsSectionNav } from "../../../_components/settings-section-nav";

/**
 * BOOP-39: the settings segment shell. The middleware
 * gates the session; this layout enforces the admin role
 * for the whole segment (every settings endpoint is
 * RequireTenantRole(RoleAdmin) server-side too — the page
 * check is UX, the 403 is the gate).
 *
 * Review B2/F3: the role reads the LIVE /api/me/tenants
 * (60s-cached, BOOP-78) rather than the mint-time claim
 * snapshot — the snapshot carries exactly one tenant (the
 * one the session was minted for), which locked invited
 * admins of a second tenant out of settings for the
 * session. 401/403 is an auth answer → honest notFound;
 * any other failure rethrows into the error boundary so
 * the screen never masquerades as "member role".
 */

export default async function SettingsLayout(props: {
  children: ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const params = await props.params;

  const { children } = props;

  const slug = decodeUrlSegment(params.slug);
  // serverGetTyped never disagrees silently: 200 answers the
  // live role, 401/403 is an auth-level "not this caller"
  // (the middleware verified membership for /t/*, so that is
  // an honest notFound), and any other status — or a thrown
  // fetch/receiver failure — propagates to the error
  // boundary rather than masquerading as "member role"
  // (review F3).
  const { status, body } =
    await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
  let role: string | null;
  if (status === 200 && body) {
    role = (body.tenants ?? []).find((t) => t.id === slug)?.role ?? null;
  } else if (status === 401 || status === 403) {
    role = null;
  } else {
    throw new Error(`membership check failed with status ${status}`);
  }
  if (role !== "admin") {
    return (
      <PageContainer maxWidth={720}>
        <Alert>
          <AlertTitle>Workspace settings require an admin</AlertTitle>
          <AlertDescription>
            Your {slug} membership has the member role. You can still view the
            workspace and its audit log.
          </AlertDescription>
          <div className="col-start-2 mt-2 flex flex-wrap gap-2">
            <Link
              href={`/t/${encodeURIComponent(slug)}/home`}
              className="inline-flex min-h-8 items-center rounded-sm border border-input px-3 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
            >
              Back to overview
            </Link>
            <Link
              href={`/t/${encodeURIComponent(slug)}/audit`}
              className="inline-flex min-h-8 items-center rounded-sm px-3 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            >
              Open audit log
            </Link>
          </div>
        </Alert>
      </PageContainer>
    );
  }
  return (
    <div className="flex flex-col">
      <SettingsSectionNav slug={slug} />
      {children}
    </div>
  );
}
