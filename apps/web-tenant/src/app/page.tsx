import { redirect } from "next/navigation";
import type { MeTenantsResponse } from "@boop/api-client/tenant";
import { ServerApiError, serverGetTyped } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/**
 * Root entry for the tenant console. Authenticated members jump straight
 * to their workspace overview; signed-in users without memberships go to
 * the onboarding-friendly no-tenants login state; everyone else lands on
 * `/login`.
 */
export default async function TenantRootPage() {
  let destination = "/login";
  try {
    const { status, body } =
      await serverGetTyped<MeTenantsResponse>("/api/me/tenants");
    if (status === 200 && body && Array.isArray(body.tenants)) {
      const first = body.tenants[0];
      destination = first?.id
        ? `/t/${encodeURIComponent(first.id)}/home`
        : "/login?state=no-tenants";
    }
  } catch (err) {
    if (
      !(
        err instanceof ServerApiError &&
        (err.status === 401 || err.status === 403)
      )
    ) {
      // Fall through to /login so an unreachable receiver fails cleanly
      // into the login screen's explicit error banner instead of 500ing.
      destination = "/login";
    }
  }
  redirect(destination);
}
