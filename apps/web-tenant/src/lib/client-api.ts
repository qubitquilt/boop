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

/** Turn receiver statuses into a useful next step without exposing wire details. */
export function tenantActionError(error: unknown, action: string): string {
  if (error instanceof BoopApiError) {
    if (error.status === 401 || error.status === 403) {
      return `You no longer have access to ${action}. Ask a workspace admin to check your membership.`;
    }
    if (error.status === 404) {
      return `We could not find ${action}. It may have been removed; refresh and try again.`;
    }
    if (error.status === 409) {
      return `We could not ${action} because the workspace changed. Refresh and try again.`;
    }
    if (error.status === 422 && error.param) {
      return `${error.param.field}: ${error.param.message}`;
    }
    if (error.status === 429) {
      return `The workspace has reached its current limit for ${action}. Try again later.`;
    }
  }
  return `We could not ${action}. Check your connection and try again.`;
}

/** fmtDuration renders a millisecond span compactly. */
export { fmtDuration };

/** fmtUSD renders a dollar figure for cards + tables. */
export function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

/**
 * runDurationMs is the one duration derivation both list pages
 * share (BOOP-130): prefer the stamped duration_ms, fall back to
 * ended_at - started_at. The fallback is the shape
 * runs_post.go's comment documents and expects: the receiver
 * deliberately refuses to stamp duration_ms (QUB-113 / EH-003),
 * so a helper both pages call is what keeps them from drifting.
 * Null when the run has not ended (an in-flight review renders
 * a dash placeholder, not a running clock).
 */
export function runDurationMs(run: {
  duration_ms?: number | null;
  started_at: string;
  ended_at?: string | null;
}): number | null {
  if (typeof run.duration_ms === "number" && run.duration_ms > 0) {
    return run.duration_ms;
  }
  if (!run.ended_at) return null;
  const ms =
    new Date(run.ended_at).getTime() - new Date(run.started_at).getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** fmtDateTime renders an ISO timestamp in the viewer's locale. */
export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
