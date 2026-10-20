/**
 * BOOP-36 D8: the admin-surface fetcher.
 *
 * Wraps the admin API calls from BOOP-32 with two execution
 * modes:
 *
 *   - Server components: `createAdminApi({baseUrl, cookie})`
 *     builds a `BoopApiClient` that forwards the incoming
 *     request's Cookie header to the receiver origin
 *     (BOOP_API_PROXY_URL). The web-admin app's
 *     `lib/admin-api.ts` builds one per request via
 *     next/headers.
 *
 *   - Client components: `adminFetch(path, init)` hits the
 *     same-origin `/api/*` proxy (next.config.mjs rewrites),
 *     so the browser's boop_admin_session cookie rides
 *     automatically — no token handling in the client.
 *
 * Errors surface through the existing BoopApiError
 * (field + message).
 */

import { BoopApiClient, BoopApiError } from "./client.ts";
import type { components } from "./types.gen.ts";

export type { components } from "./types.gen.ts";
export { BoopApiClient, BoopApiError };

export interface AdminApiOptions {
  /** Absolute receiver origin (server-side callers only). */
  baseUrl: string;
  /** Raw Cookie header to forward (e.g. from next/headers). */
  cookie?: string;
  /** Test seam. */
  fetchImpl?: typeof fetch;
}

/**
 * createAdminApi builds the admin-facing client. The
 * forwarded Cookie header is what authenticates the
 * receiver's /api/admin/* gate (RequireSession accepts the
 * boop_admin_session cookie, BOOP-36).
 */
export function createAdminApi(opts: AdminApiOptions): BoopApiClient {
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    if (opts.cookie) headers.set("cookie", opts.cookie);
    const impl = opts.fetchImpl ?? fetch;
    return impl(input, { ...init, headers });
  };
  return new BoopApiClient(opts.baseUrl, fetchImpl);
}

/**
 * adminFetch is the browser-side fetch through the
 * same-origin proxy. `credentials: "include"` is the
 * same-origin default but stays explicit: the whole
 * contract is "the admin session cookie rides".
 */
export async function adminFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, {
    ...init,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
}

/** adminFetch + the receiver's error contract (BoopApiError). */
export async function adminJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await adminFetch(path, init);
  const raw = await res.text();
  if (!res.ok) {
    let param: { field: string; message: string } | undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null && typeof parsed === "object" &&
        typeof (parsed as Record<string, unknown>)["field"] === "string" &&
        typeof (parsed as Record<string, unknown>)["message"] === "string"
      ) {
        param = parsed as { field: string; message: string };
      }
    } catch {
      // plain-text error body
    }
    throw new BoopApiError(res.status, `boop api ${res.status}: ${raw.slice(0, 200)}`, param);
  }
  return JSON.parse(raw || "{}") as T;
}

// --- typed wrappers (the nine + two admin operations) ----
// Thin named exports over BoopApiClient so pages read as
// data-fetching calls, not method chains. Each takes the
// shared client so the caller controls the execution mode.

export type AdminApi = BoopApiClient;
export type AdminTenantEntry = components["schemas"]["AdminTenantEntry"];
export type AdminTenantListResponse = components["schemas"]["AdminTenantListResponse"];
export type TenantConfig = components["schemas"]["TenantConfig"];
export type KpiBlock = components["schemas"]["KpiBlock"];
export type TimeSeriesResponse = components["schemas"]["TimeSeriesResponse"];
export type ByTenantResponse = components["schemas"]["ByTenantResponse"];
export type PlatformAuditResponse = components["schemas"]["PlatformAuditResponse"];
export type BillingResponse = components["schemas"]["BillingResponse"];
export type AdminRunsResponse = components["schemas"]["AdminRunsResponse"];
export type AdminRunWithDiagnostics = components["schemas"]["AdminRunWithDiagnostics"];

// BOOP-132: the cross-tenant runs read surface.
export async function adminRunsList(api: AdminApi, query = ""): Promise<AdminRunsResponse> {
  return api.adminRuns(query);
}

export async function adminRunGet(api: AdminApi, id: string): Promise<AdminRunWithDiagnostics> {
  return api.adminRun(id);
}

// BOOP-137: the persisted-run-log presign for a terminal run.
export async function adminRunGetLogs(api: AdminApi, id: string): Promise<components["schemas"]["AdminRunLogsResponse"]> {
  return api.adminRunLogs(id);
}

// BOOP-140: the system-health aggregation for the /system page.
export async function adminSystemHealth(api: AdminApi): Promise<components["schemas"]["AdminSystemHealthResponse"]> {
  return api.adminSystemHealth();
}

// BOOP-142: the session-gated rerun (confirm + reason).
/**
 * adminRerunRun asks for a re-run of a run.
 *
 * BOOP-368 / BOOP-369: `target` names the stage to run again. The
 * scope names the macro stage a sub-stage lives in; empty for a macro
 * stage. With no target the re-run resumes: it continues the prior run
 * from the stage it had reached.
 */
export async function adminRerunRun(
  api: AdminApi,
  id: string,
  reason: string,
  target?: { stage: string; scope?: string },
): Promise<components["schemas"]["AdminRerunResponse"]> {
  return api.adminRerunRun(id, {
    confirm: true,
    reason,
    ...(target?.stage ? { stage: target.stage } : {}),
    ...(target?.scope ? { scope: target.scope } : {}),
  });
}

// BOOP-143: the deliberate cancel (confirm + reason).
export async function adminCancelRun(api: AdminApi, id: string, reason: string): Promise<components["schemas"]["AdminCancelResponse"]> {
  return api.adminCancelRun(id, { confirm: true, reason });
}

export async function listAdminTenants(api: AdminApi, query = ""): Promise<AdminTenantListResponse> {
  return api.adminTenants(query);
}

export async function getAdminTenantConfig(api: AdminApi, id: string): Promise<TenantConfig> {
  return api.adminTenantConfig(id);
}

export async function patchAdminTenantConfigField(
  api: AdminApi,
  id: string,
  field: string,
  doc: unknown,
  overrideReason: string,
): Promise<TenantConfig> {
  return api.patchAdminConfigField(id, field, doc, overrideReason);
}

export async function pauseTenant(api: AdminApi, id: string): Promise<components["schemas"]["TenantPauseAction"]> {
  return api.pauseTenant(id);
}

export async function resumeTenant(api: AdminApi, id: string): Promise<components["schemas"]["TenantPauseAction"]> {
  return api.resumeTenant(id);
}

export async function onboardTenantRepo(
  api: AdminApi,
  id: string,
  owner: string,
  name: string,
): Promise<components["schemas"]["OnboardTenantRepoResponse"]> {
  return api.onboardTenantRepo(id, owner, name);
}

export async function getAdminMetrics(api: AdminApi): Promise<KpiBlock> {
  return api.adminMetrics();
}

export async function getPlatformSeries(api: AdminApi, query = ""): Promise<TimeSeriesResponse> {
  return api.adminSeries(query);
}

export async function getPlatformByTenant(api: AdminApi, query = ""): Promise<ByTenantResponse> {
  return api.adminByTenant(query);
}

export async function listPlatformAudit(api: AdminApi, query = ""): Promise<PlatformAuditResponse> {
  return api.adminAudit(query);
}

export async function getPlatformBilling(api: AdminApi): Promise<BillingResponse> {
  return api.adminBilling();
}
