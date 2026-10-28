import { notFound } from "next/navigation";
import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";
import { adminRunGet, BoopApiError } from "@boop/api-client/admin";
import { adminApi } from "../../../lib/admin-api";
import { RunDetailLive } from "../run-detail-live";


// Static page title. The page renders as "Run detail" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Run detail" };

// BOOP-133 (static detail) + BOOP-139 (live wrapper): the
// diagnostics the removed Go dashboard (BOOP-45) used to
// render, back as JSON over BOOP-132's aggregation. Server
// fetch of the first paint; the client keeps it live.

export const dynamic = "force-dynamic";

export default async function RunDetailPage(
  props: { params: Promise<{ id: string }> }
) {
  const { id } = await props.params;
  const api = await adminApi();
  let data: AdminRunWithDiagnostics;
  try {
    data = await adminRunGet(api, id);
  } catch (err) {
    if (err instanceof BoopApiError && err.status === 404) notFound();
    throw err;
  }
  return <RunDetailLive initial={data} />;
}
