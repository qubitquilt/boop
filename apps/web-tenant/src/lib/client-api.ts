import { TenantApiClient } from "@boop/api-client/tenant";
import { BoopApiError } from "@boop/api-client";
import { fmtDuration } from "@boop/ui/lib/duration";

/**
 * The browser-side API handle. Empty base URL = relative
 * fetch = the same-origin /api proxy, which forwards the
 * boop_session cookie. One client per call site is fine:
 * the class is stateless over fetch.
 */
export function tenantApi(): TenantApiClient {
  return new TenantApiClient("");
}

export { BoopApiError };

/** fmtDuration renders a millisecond span compactly. */
export { fmtDuration };

/** fmtUSD renders a dollar figure for cards + tables. */
export function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

/** A queued run has no start; its enqueue time is its feed position. */
export function runStartTime(run: {
  started_at?: string | null;
  enqueued_at?: string | null;
}): string | null {
  return run.started_at ?? run.enqueued_at ?? null;
}

/**
 * The execution start is the real start, never the enqueue time. A run
 * canceled or failed while still queued has an enqueue time and an end
 * but no start; its wait is not execution time. Feed position and wait
 * labels use runStartTime; runtime math uses this.
 */
export function runExecutionStart(run: {
  started_at?: string | null;
}): string | null {
  return run.started_at ?? null;
}

/**
 * runDurationMs is the one duration derivation both list pages
 * share (BOOP-130): prefer the stamped duration_ms, fall back to
 * ended_at - started_at. The fallback is the shape
 * runs_post.go's comment documents and expects: the receiver
 * deliberately refuses to stamp duration_ms (QUB-113 / EH-003),
 * so a helper both pages call is what keeps them from drifting.
 * Null when the run has not ended or never started. A queued run
 * that ended without running has no execution duration, only a wait.
 */
export function runDurationMs(run: {
  duration_ms?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
}): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) {
    return run.duration_ms;
  }
  const start = runExecutionStart(run);
  if (!run.ended_at || !start) return null;
  const ms = new Date(run.ended_at).getTime() - new Date(start).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** fmtDateTime renders an ISO timestamp in the viewer's locale. */
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * fmtDateTimeUTC is fmtDateTime's deterministic twin: a pinned locale
 * and time zone, so server HTML and the hydration render agree on the
 * text. LocalTime uses it for the pre-hydration snapshot; a client-only
 * row never needs it (BOOP-479 review O2).
 */
export function fmtDateTimeUTC(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
}
