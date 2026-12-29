import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import { tenantServerError } from "@/lib/action-error";
import type {
  AcceptanceResult,
  Goal,
  Plan,
  TenantAcceptanceResultsResponse,
  TenantGoalPlanResponse,
  TenantInitiativesResponse,
  TenantTicketsResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { GoalDetailClient } from "./goal-detail-client";

export const metadata = { title: "Goal detail" };

/**
 * Goal detail page (BOOP-551, #1061; BOOP-554, #1064).
 *
 * Unknown or cross-tenant goals return 404 from the receiver and render
 * notFound(). Initiatives, adopted tickets, and the goal's latest durable
 * plan are loaded alongside the goal. A failed plan lookup fails closed by
 * passing `initialPlanError` instead of pretending the goal has no plan.
 */
export default async function TenantGoalDetailPage(props: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const params = await props.params;
  const slug = decodeUrlSegment(params.slug);
  const goalId = decodeUrlSegment(params.id);

  const initiativesPromise = serverGet<TenantInitiativesResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/initiatives`,
  )
    .then((body) => body.initiatives)
    .catch(() => []);

  const ticketsPromise = serverGet<TenantTicketsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/tickets?goal_id=${encodeURIComponent(goalId)}`,
  )
    .then((body) => body.tickets)
    .catch(() => []);

  const planPromise = serverGet<TenantGoalPlanResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}/plan`,
  ).then(
    (body) => ({
      plan: body.plan ?? null,
      error: null as string | null,
    }),
    (err: unknown) => ({
      plan: null as Plan | null,
      error: tenantServerError(err, "load the goal plan"),
    }),
  );

  const acceptancePromise = serverGet<TenantAcceptanceResultsResponse>(
    `/api/tenants/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}/acceptance-results`,
  )
    .then((body) => body.results)
    .catch((err: unknown) => {
      if (err instanceof ServerApiError && err.status === 404) return [];
      throw err;
    });

  let goal: Goal;
  let initiatives: TenantInitiativesResponse["initiatives"];
  let tickets: TenantTicketsResponse["tickets"];
  let planResult: { plan: Plan | null; error: string | null };
  let acceptanceResults: AcceptanceResult[];
  try {
    [goal, initiatives, tickets, planResult, acceptanceResults] =
      await Promise.all([
        serverGet<Goal>(
          `/api/tenants/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}`,
        ),
        initiativesPromise,
        ticketsPromise,
        planPromise,
        acceptancePromise,
      ]);
  } catch (err) {
    if (
      err instanceof ServerApiError &&
      (err.status === 404 || err.status === 403)
    ) {
      notFound();
    }
    throw err;
  }

  return (
    <GoalDetailClient
      slug={slug}
      initialGoal={goal}
      initiatives={initiatives}
      tickets={tickets}
      initialPlan={planResult.plan}
      initialPlanError={planResult.error}
      initialAcceptanceResults={acceptanceResults}
    />
  );
}
