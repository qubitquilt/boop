import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type {
  AcceptanceResult,
  TenantAcceptanceResultsResponse,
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

  // BOOP-556: progress and the "Blocked" reading come from recorded
  // acceptance results, never from inventing a criterion pass result.
  // One failed acceptance read must not hide the goals list: show the
  // goals with unmeasured progress and surface the failure in initialError.
  let acceptanceError: string | null = null;
  const acceptanceEntries = await Promise.all(
    goals.map(async (goal): Promise<[string, AcceptanceResult[]]> => {
      try {
        const body = await serverGet<TenantAcceptanceResultsResponse>(
          `/api/tenants/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goal.id)}/acceptance-results`,
        );
        return [goal.id, body.results];
      } catch (err) {
        if (!(err instanceof ServerApiError && err.status === 404)) {
          acceptanceError ??= tenantServerError(err, "load acceptance progress");
        }
        return [goal.id, []];
      }
    }),
  );
  const initialAcceptanceResults: Record<string, AcceptanceResult[]> =
    Object.fromEntries(acceptanceEntries);
  if (acceptanceError) {
    initialError = initialError
      ? `${initialError} ${acceptanceError}`
      : acceptanceError;
  }

  return (
    <GoalsView
      slug={slug}
      initialGoals={goals}
      initialInitiatives={initiatives}
      initialAcceptanceResults={initialAcceptanceResults}
      initialError={initialError}
      initialTab={initialTab}
    />
  );
}
