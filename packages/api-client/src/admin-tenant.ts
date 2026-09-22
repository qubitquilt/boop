/**
 * BOOP-286: the per-tenant admin fetchers. The
 * /api/admin/tenants/<id>/* mirrors reuse the tenant-side
 * response shapes (same handlers, platform-admin gate), so
 * the types come straight off the generated components.
 * Server components build the client with createAdminApi
 * (admin.ts); client components use the same-origin
 * provider instead.
 */

import type { BoopApiClient } from "./client.ts";
import type { components } from "./types.gen.ts";

export type AdminApi = BoopApiClient;
export type TenantSummary = components["schemas"]["TenantSummary"];
export type TenantRunsResponse = components["schemas"]["TenantRunsResponse"];
export type PRsResponse = components["schemas"]["PRsResponse"];
export type TenantAuditResponse = components["schemas"]["TenantAuditResponse"];
export type TenantKpi = components["schemas"]["TenantKpi"];
export type AdminTenantReposResponse = components["schemas"]["AdminTenantReposResponse"];
export type AdminTenantMembersResponse = components["schemas"]["AdminTenantMembersResponse"];
export type AdminTenantOffboardResponse = components["schemas"]["AdminTenantOffboardResponse"];

export type ReportDimension = "by-model" | "by-skill" | "by-user" | "by-repo";

export async function getAdminTenantSummary(api: AdminApi, id: string): Promise<TenantSummary> {
  return api.adminTenantSummary(id);
}

export async function listAdminTenantRuns(api: AdminApi, id: string, query = ""): Promise<TenantRunsResponse> {
  return api.adminTenantRuns(id, query);
}

export async function listAdminTenantPRs(api: AdminApi, id: string, query = ""): Promise<PRsResponse> {
  return api.adminTenantPRs(id, query);
}

export async function getAdminTenantReport(api: AdminApi, id: string, dimension: ReportDimension, query = ""): Promise<unknown> {
  return api.adminTenantReport(id, dimension, query);
}

export async function listAdminTenantAudit(api: AdminApi, id: string, query = ""): Promise<TenantAuditResponse> {
  return api.adminTenantAudit(id, query);
}

export async function getAdminTenantKpis(api: AdminApi, id: string): Promise<TenantKpi> {
  return api.adminTenantKPIs(id);
}

export async function listAdminTenantRepos(api: AdminApi, id: string): Promise<AdminTenantReposResponse> {
  return api.adminTenantRepos(id);
}

export async function listAdminTenantMembers(api: AdminApi, id: string): Promise<AdminTenantMembersResponse> {
  return api.adminTenantMembers(id);
}

export async function offboardTenant(api: AdminApi, id: string): Promise<AdminTenantOffboardResponse> {
  return api.adminTenantOffboard(id);
}
