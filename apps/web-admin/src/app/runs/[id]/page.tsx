import { notFound } from "next/navigation";
import type { AdminRunWithDiagnostics } from "@boop/api-client/admin";
import { adminRunGet, BoopApiError } from "@boop/api-client/admin";
import { adminApi } from "../../../lib/admin-api";
import { RunDetailLive } from "../run-detail-live";

// BOOP-384 (static detail) + BOOP-390 (live wrapper): the
// diagnostics the removed Go dashboard (BOOP-288) used to
// render, back as JSON over BOOP-383's aggregation. Server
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
