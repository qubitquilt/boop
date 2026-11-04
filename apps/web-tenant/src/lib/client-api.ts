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

// BOOP-479 review F1/F3: the failure copy lives in the neutral
// action-error module so the server path can map a ServerApiError
// through it without importing this browser handle. Re-exported here
// because the console's client views already import this module for
// tenantApi and the formatters.
export { tenantActionError } from "@/lib/action-error";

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
