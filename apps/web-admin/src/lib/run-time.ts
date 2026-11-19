import { fmtDuration } from "@boop/ui/lib/duration";

/**
 * runStartTime is the run's feed position when it is absent of a
 * start. A queued or parked run has no started_at; its enqueued_at
 * holds the position. Shared across the runs list, the inspector,
 * the detail header, and the failed-runs table so they cannot drift.
 */
export function runStartTime(run: {
  started_at?: string | null;
  enqueued_at?: string | null;
}): string | null {
  return run.started_at ?? run.enqueued_at ?? null;
}

/**
 * The execution start is the real start, never the enqueue time. A run
 * that ends while still queued has an end and an enqueue time but no
 * start; counting its wait as runtime mislabels queue time as execution.
 * Feed position and wait labels use runStartTime; runtime math uses this.
 */
export function runExecutionStart(run: {
  started_at?: string | null;
}): string | null {
  return run.started_at ?? null;
}

/**
 * waitedLabel turns a queued or parked run's enqueue time into the
 * elapsed wait the dashboard shows. Without enqueued_at it degrades
 * to a bare "waiting" — the distinction is the contract the tenant
 * API test asserts on the response and this helper asserts on screen.
 */
export function waitedLabel(
  run: { enqueued_at?: string | null },
  now: number | null,
): string {
  if (!run.enqueued_at || now == null) return "waiting";
  const at = new Date(run.enqueued_at).getTime();
  if (Number.isNaN(at)) return "waiting";
  return `waited · ${fmtDuration(Math.max(0, now - at))}`;
}
