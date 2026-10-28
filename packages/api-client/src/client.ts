/**
 * BOOP-33: the typed fetcher for the boop receiver API.
 *
 * Types come from ./types.gen.ts (GENERATED from
 * apps/api/openapi.yaml — regenerate with `make api-gen`,
 * never hand-edit). This module is the thin runtime wrapper
 * the Next.js admin + tenant UIs consume: one
 * `BoopApiClient` per base URL, cookie-forwarding auth
 * (the boop_session cookie travels with the browser's own
 * request), JSON body parsing, and error surfacing with
 * the field+reason shape the receiver's 400/422 bodies
 * use.
 */

import type { components, operations } from "./types.gen.ts";

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Parse a ParamError body ({field, message}) when present. */
function parseParamError(raw: string): { field: string; message: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed["field"] === "string" && typeof parsed["message"] === "string") {
      return { field: parsed["field"], message: parsed["message"] };
    }
  } catch {
    // plain-text error body
  }
  return null;
}

/**
 * parseJSONBody keeps the receiver's error body available to callers
 * that need a field the message drops — the on-demand trigger's 409
 * carries the duplicate run's `run_id`, which the UI turns into a
 * "View run" link. A non-JSON or empty body is undefined.
 */
function parseJSONBody(raw: string): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export class BoopApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** {field, message} when the receiver sent the structured shape. */
    readonly param?: { field: string; message: string },
    /** The parsed error body, when the receiver sent one. */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "BoopApiError";
  }
}

export type { components, operations };

// Me is the GET /api/me body shape (BOOP-24): the verified
// claims echo. Typed off the spec's SessionMe schema via the
// generated components.
export type Me = {
  sub: string;
  exp: number;
  iat: number;
  jti: string;
  tenants: components["schemas"]["SessionTenantClaim"][];
  platform_admin?: boolean;
};

/**
 * BoopApiClient is the typed fetcher. `fetchImpl` defaults
 * to the global fetch; tests inject a fake. Credential
 * handling: `credentials: "include"` lets a browser UI ride
 * the boop_session cookie; server-side callers pass a
 * Cookie header via the init headers.
 */
export class BoopApiClient {
  constructor(
    readonly baseUrl: string,
    private fetchImpl: typeof fetch = ((url, init) => fetch(url, init)) as typeof fetch,
  ) {}

  private async dispatch(path: string, init: RequestInit): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(isRecord(init.headers) ? init.headers : {}),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new BoopApiError(
        res.status,
        `boop api ${res.status}: ${raw.slice(0, 200)}`,
        parseParamError(raw) ?? undefined,
        parseJSONBody(raw),
      );
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      // A 2xx with a non-JSON body is server misbehavior;
      // surface it rather than handing the caller junk.
      throw new BoopApiError(res.status, `boop api ${res.status}: non-JSON body`, undefined);
    }
  }

  private get(path: string): Promise<unknown> {
    return this.dispatch(path, { method: "GET" });
  }

  private post(path: string, body?: unknown): Promise<unknown> {
    return this.dispatch(path, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  private patch(path: string, body?: unknown): Promise<unknown> {
    return this.dispatch(path, { method: "PATCH", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  /**
   * dispatchJSON is the subclass seam: the tenant UI's
   * phase-12 routes (src/tenant.ts) ride the same
   * dispatch/error path as the core methods without
   * reaching into the private primitives.
   */
  protected async dispatchJSON(method: string, path: string, body?: unknown): Promise<unknown> {
    switch (method) {
      case "GET":
        return this.get(path);
      case "POST":
        return this.post(path, body);
      case "PATCH":
        return this.patch(path, body);
      case "PUT":
        return this.dispatch(path, { method: "PUT", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      case "DELETE":
        return this.dispatch(path, { method: "DELETE" });
      default:
        throw new Error(`boop api: unsupported method ${method}`);
    }
  }

  // --- typed aliases for the routes the UIs hit ------------

  async me(): Promise<Me> {
    return (await this.get("/api/me")) as Me;
  }

  async meTenants(): Promise<components["schemas"]["MeTenantsResponse"]> {
    return (await this.get("/api/me/tenants")) as components["schemas"]["MeTenantsResponse"];
  }

  async tenantSummary(id: string): Promise<components["schemas"]["TenantSummary"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}`)) as components["schemas"]["TenantSummary"];
  }

  async tenantConfig(id: string): Promise<components["schemas"]["TenantConfig"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/config`)) as components["schemas"]["TenantConfig"];
  }

  async adminTenantConfig(id: string): Promise<components["schemas"]["TenantConfig"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/config`)) as components["schemas"]["TenantConfig"];
  }

  async tenantRuns(id: string, query = ""): Promise<components["schemas"]["TenantRunsResponse"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/runs${query ? `?${query}` : ""}`)) as components["schemas"]["TenantRunsResponse"];
  }

  async tenantPRs(id: string, query = ""): Promise<components["schemas"]["PRsResponse"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/prs${query ? `?${query}` : ""}`)) as components["schemas"]["PRsResponse"];
  }

  async tenantRunArtifacts(id: string, runId: string): Promise<components["schemas"]["TenantArtifactsResponse"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/artifacts`)) as components["schemas"]["TenantArtifactsResponse"];
  }

  async tenantRunFeedback(id: string, runId: string): Promise<components["schemas"]["FeedbackListResponse"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/feedback`)) as components["schemas"]["FeedbackListResponse"];
  }

  async tenantAudit(id: string, query = ""): Promise<components["schemas"]["TenantAuditResponse"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/audit${query ? `?${query}` : ""}`)) as components["schemas"]["TenantAuditResponse"];
  }

  async tenantKPIs(id: string): Promise<components["schemas"]["TenantKpi"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/kpis`)) as components["schemas"]["TenantKpi"];
  }

  async tenantReport(
    id: string,
    dimension: "by-model" | "by-skill" | "by-user" | "by-repo",
    query = "",
  ): Promise<unknown> {
    return this.get(`/api/tenants/${encodeURIComponent(id)}/reports/${dimension}${query ? `?${query}` : ""}`);
  }

  async triggerReview(
    id: string,
    owner: string,
    repo: string,
    number: number,
  ): Promise<components["schemas"]["OnDemandReviewResponse"]> {
    const body = await this.post(
      `/api/tenants/${encodeURIComponent(id)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/review`,
    );
    return body as components["schemas"]["OnDemandReviewResponse"];
  }

  // BOOP-48: the persona picker's data (tier-filtered).
  async tenantPersonas(id: string): Promise<operations["listTenantPersonas"]["responses"][200]["content"]["application/json"]> {
    return (await this.get(`/api/tenants/${encodeURIComponent(id)}/personas`)) as operations["listTenantPersonas"]["responses"][200]["content"]["application/json"];
  }

  // BOOP-48: admin persona CRUD + preview.
  async adminPersonas(): Promise<operations["listPersonas"]["responses"][200]["content"]["application/json"]> {
    return (await this.get("/api/admin/personas")) as operations["listPersonas"]["responses"][200]["content"]["application/json"];
  }

  async adminPersonaPreview(
    id: string,
    body: { walkthrough: string; diff_summary: string; addendum?: unknown },
  ): Promise<operations["previewPersona"]["responses"][200]["content"]["application/json"]> {
    return (await this.post(`/api/admin/personas/${encodeURIComponent(id)}/preview`, body)) as operations["previewPersona"]["responses"][200]["content"]["application/json"];
  }

  async patchTenantConfigField(id: string, field: string, doc: unknown): Promise<components["schemas"]["TenantConfig"]> {
    return (await this.patch(`/api/tenants/${encodeURIComponent(id)}/config/${encodeURIComponent(field)}`, doc)) as components["schemas"]["TenantConfig"];
  }

  async adminMetrics(): Promise<components["schemas"]["KpiBlock"]> {
    return (await this.get("/api/admin/metrics")) as components["schemas"]["KpiBlock"];
  }

  async adminSeries(query = ""): Promise<components["schemas"]["TimeSeriesResponse"]> {
    return (await this.get(`/api/admin/metrics/series${query ? `?${query}` : ""}`)) as components["schemas"]["TimeSeriesResponse"];
  }

  async adminByTenant(query = ""): Promise<components["schemas"]["ByTenantResponse"]> {
    return (await this.get(`/api/admin/metrics/by-tenant${query ? `?${query}` : ""}`)) as components["schemas"]["ByTenantResponse"];
  }

  async adminBilling(): Promise<components["schemas"]["BillingResponse"]> {
    return (await this.get("/api/admin/billing")) as components["schemas"]["BillingResponse"];
  }

  /**
   * adminSecretRotation fetches the read-only platform
   * secret status (BOOP-44 D8) — fingerprints only.
   */
  async adminSecretRotation(): Promise<components["schemas"]["AdminSecretRotationResponse"]> {
    return (await this.get("/api/admin/settings/secret-rotation")) as components["schemas"]["AdminSecretRotationResponse"];
  }

  /**
   * adminModelMix fetches the per-model runs+cost
   * aggregation (BOOP-44 D3). Default window 30d.
   */
  async adminModelMix(query = ""): Promise<components["schemas"]["AdminModelMixResponse"]> {
    return (await this.get(`/api/admin/metrics/models${query ? `?${query}` : ""}`)) as components["schemas"]["AdminModelMixResponse"];
  }

  async adminAudit(query = ""): Promise<components["schemas"]["PlatformAuditResponse"]> {
    return (await this.get(`/api/admin/audit${query ? `?${query}` : ""}`)) as components["schemas"]["PlatformAuditResponse"];
  }

  async adminTenants(query = ""): Promise<components["schemas"]["AdminTenantListResponse"]> {
    return (await this.get(`/api/admin/tenants${query ? `?${query}` : ""}`)) as components["schemas"]["AdminTenantListResponse"];
  }

  async patchAdminConfigField(
    id: string,
    field: string,
    doc: unknown,
    overrideReason: string,
  ): Promise<components["schemas"]["TenantConfig"]> {
    return (await this.patch(
      `/api/admin/tenants/${encodeURIComponent(id)}/config/${encodeURIComponent(field)}`,
      { doc, override_reason: overrideReason },
    )) as components["schemas"]["TenantConfig"];
  }

  async pauseTenant(id: string): Promise<components["schemas"]["TenantPauseAction"]> {
    return (await this.post(`/api/admin/tenants/${encodeURIComponent(id)}/pause`)) as components["schemas"]["TenantPauseAction"];
  }

  async resumeTenant(id: string): Promise<components["schemas"]["TenantPauseAction"]> {
    return (await this.post(`/api/admin/tenants/${encodeURIComponent(id)}/resume`)) as components["schemas"]["TenantPauseAction"];
  }

  async onboardTenantRepo(id: string, owner: string, name: string): Promise<components["schemas"]["OnboardTenantRepoResponse"]> {
    return (await this.post(`/api/admin/tenants/${encodeURIComponent(id)}/repos`, { owner, name })) as components["schemas"]["OnboardTenantRepoResponse"];
  }

  // --- BOOP-43: the tenant-detail admin mirrors -----------

  async adminTenantSummary(id: string): Promise<components["schemas"]["TenantSummary"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}`)) as components["schemas"]["TenantSummary"];
  }

  async adminTenantRuns(id: string, query = ""): Promise<components["schemas"]["TenantRunsResponse"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/runs${query ? `?${query}` : ""}`)) as components["schemas"]["TenantRunsResponse"];
  }

  // BOOP-132: the cross-tenant runs read surface.
  async adminRuns(query = ""): Promise<components["schemas"]["AdminRunsResponse"]> {
    return (await this.get(`/api/admin/runs${query ? `?${query}` : ""}`)) as components["schemas"]["AdminRunsResponse"];
  }

  async adminRun(id: string): Promise<components["schemas"]["AdminRunWithDiagnostics"]> {
    return (await this.get(`/api/admin/runs/${encodeURIComponent(id)}`)) as components["schemas"]["AdminRunWithDiagnostics"];
  }

  // BOOP-137: the persisted-run-log presign for a terminal run.
  async adminRunLogs(id: string): Promise<components["schemas"]["AdminRunLogsResponse"]> {
    return (await this.get(`/api/admin/runs/${encodeURIComponent(id)}/logs`)) as components["schemas"]["AdminRunLogsResponse"];
  }

  // BOOP-140: the system-health aggregation for the /system page.
  async adminSystemHealth(): Promise<components["schemas"]["AdminSystemHealthResponse"]> {
    return (await this.get("/api/admin/system/health")) as components["schemas"]["AdminSystemHealthResponse"];
  }

  // BOOP-142: the session-gated rerun (confirm + reason).
  // BOOP-368 / BOOP-369: the body may name the stage to run again
  // (the retrigger). The scope names the macro stage a sub-stage
  // lives in; empty for a macro stage. The body type is the
  // generated one, so a field added to the schema reaches the
  // callers instead of leaving a copy behind.
  async adminRerunRun(
    id: string,
    body: components["schemas"]["AdminRerunRequest"],
  ): Promise<components["schemas"]["AdminRerunResponse"]> {
    return (await this.post(`/api/admin/runs/${encodeURIComponent(id)}/rerun`, body)) as components["schemas"]["AdminRerunResponse"];
  }

  // BOOP-143: the deliberate cancel (confirm + reason).
  async adminCancelRun(id: string, body: { confirm: boolean; reason: string }): Promise<components["schemas"]["AdminCancelResponse"]> {
    return (await this.post(`/api/admin/runs/${encodeURIComponent(id)}/cancel`, body)) as components["schemas"]["AdminCancelResponse"];
  }

  async adminTenantPRs(id: string, query = ""): Promise<components["schemas"]["PRsResponse"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/prs${query ? `?${query}` : ""}`)) as components["schemas"]["PRsResponse"];
  }

  async adminTenantReport(
    id: string,
    dimension: "by-model" | "by-skill" | "by-user" | "by-repo",
    query = "",
  ): Promise<unknown> {
    return this.get(`/api/admin/tenants/${encodeURIComponent(id)}/reports/${dimension}${query ? `?${query}` : ""}`);
  }

  async adminTenantAudit(id: string, query = ""): Promise<components["schemas"]["TenantAuditResponse"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/audit${query ? `?${query}` : ""}`)) as components["schemas"]["TenantAuditResponse"];
  }

  async adminTenantKPIs(id: string): Promise<components["schemas"]["TenantKpi"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/kpis`)) as components["schemas"]["TenantKpi"];
  }

  async adminTenantRepos(id: string): Promise<components["schemas"]["AdminTenantReposResponse"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/repos`)) as components["schemas"]["AdminTenantReposResponse"];
  }

  async adminTenantMembers(id: string): Promise<components["schemas"]["AdminTenantMembersResponse"]> {
    return (await this.get(`/api/admin/tenants/${encodeURIComponent(id)}/members`)) as components["schemas"]["AdminTenantMembersResponse"];
  }

  /**
   * adminTenantOffboard deletes the tenant's IngressRoute CR
   * + repo PVCs/Leases and stamps offboarded_at (BOOP-43).
   * 409 = in-flight runs must drain first, or already
   * offboarded.
   */
  async adminTenantOffboard(id: string): Promise<components["schemas"]["AdminTenantOffboardResponse"]> {
    return (await this.del(`/api/admin/tenants/${encodeURIComponent(id)}`)) as components["schemas"]["AdminTenantOffboardResponse"];
  }

  private async del(path: string): Promise<unknown> {
    return this.dispatch(path, { method: "DELETE" });
  }

  /**
   * logout revokes the session jti (BOOP-24). The route
   * clears the cookie; the response is 200 with no body.
   */
  async logout(): Promise<void> {
    await this.post("/auth/logout");
  }
}
