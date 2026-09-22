import { TenantApiClient } from "@boop/api-client/src/tenant";
import { BoopApiError } from "@boop/api-client/src/client";

/**
 * The browser-side API handle. Empty base URL = relative
 * fetch = the same-origin /api proxy, which forwards the
 * boop_session cookie. One client per call site is fine —
 * the class is stateless over fetch.
 */
export function tenantApi(): TenantApiClient {
  return new TenantApiClient("");
}

export { BoopApiError };

/** fmtUSD renders a dollar figure for cards + tables. */
export function fmtUSD(v: number): string {
  return `$${v.toFixed(2)}`;
}

/** fmtDuration renders a millisecond span compactly. */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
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
