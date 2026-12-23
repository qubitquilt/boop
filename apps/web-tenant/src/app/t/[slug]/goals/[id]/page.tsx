import { notFound } from "next/navigation";
import { ServerApiError, serverGet } from "@/lib/server-api";
import type {
  Goal,
  TenantInitiativesResponse,
  TenantTicketsResponse,
} from "@boop/api-client/tenant";
import { decodeUrlSegment } from "@boop/ui/lib/url";
import { GoalDetailClient } from "./goal-detail-client";

export const metadata = { title: "Goal detail" };

/**
 * Goal detail page (BOOP-551, #1061).
 *
 * Unknown or cross-tenant goals return 404 from the receiver and render
 * notFound(). Initiatives and adopted tickets are loaded alongside the goal
 * so the header links back to the parent initiative and the Tickets tab shows
 * every ticket adopted onto this goal.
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

  let goal: Goal;
  let initiatives: TenantInitiativesResponse["initiatives"];
  let tickets: TenantTicketsResponse["tickets"];
  try {
    [goal, initiatives, tickets] = await Promise.all([
      serverGet<Goal>(
        `/api/tenants/${encodeURIComponent(slug)}/goals/${encodeURIComponent(goalId)}`,
      ),
      initiativesPromise,
      ticketsPromise,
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
    />
  );
}
