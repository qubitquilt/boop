import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type {
  TenantGoalsResponse,
  TenantInitiativesResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { GoalsView } from "./goals-view";

/**
 * Goals & Initiatives surface (BOOP-551, #1061).
 *
 * Renders the tenant's goals and 2-level initiative tree alongside the two
 * authoring forms (New goal and New initiative).
 */
export default async function TenantGoalsPage(props: {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ tab?: string }>;
}) {
  const params = await props.params;
  const searchParams = props.searchParams ? await props.searchParams : {};
  const slug = decodeUrlSegment(params.slug);
  const initialTab =
    searchParams.tab === "initiatives" ? "initiatives" : "goals";

  let goals: TenantGoalsResponse["goals"] = [];
  let initiatives: TenantInitiativesResponse["initiatives"] = [];
  let initialError: string | null = null;

  try {
    const [goalsBody, initiativesBody] = await Promise.all([
      serverGet<TenantGoalsResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/goals`,
      ),
      serverGet<TenantInitiativesResponse>(
        `/api/tenants/${encodeURIComponent(slug)}/initiatives`,
      ),
    ]);
    goals = goalsBody.goals;
    initiatives = initiativesBody.initiatives;
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    ) {
      notFound();
    }
    initialError = tenantServerError(err, "load goals and initiatives");
  }

  return (
    <GoalsView
      slug={slug}
      initialGoals={goals}
      initialInitiatives={initiatives}
      initialError={initialError}
      initialTab={initialTab}
    />
  );
}
