/**
 * The fixture route table.
 *
 * This is the one place to add a receiver fixture. Each value is either
 * a response body or a function of the request's query string (for the
 * routes the pages filter server-side).
 *
 * Path keys are compared exactly; query strings are parsed separately
 * by the server and handed to function-valued routes.
 */

import {
  ADMIN_ADMINS,
  ADMIN_BILLING,
  ADMIN_BY_TENANT,
  ADMIN_FLAGS,
  ADMIN_METRICS,
  ADMIN_METRICS_KPIS,
  ADMIN_MODEL_MIX,
  ADMIN_PERSONAS,
  ADMIN_PROFILES,
  ADMIN_RETRO_THEMES,
  ADMIN_RUN_LEGACY,
  ADMIN_RUN_STAGED,
  ADMIN_SECRET_ROTATION,
  ADMIN_SERIES,
  ADMIN_TENANT_MEMBERS,
  ADMIN_TENANT_REPOS,
  ADMIN_TENANT_RUNS,
  ADMIN_TENANTS,
  adminAuditFixture,
  adminRetrospectivesFixture,
  adminRunsQuery,
} from "./fixtures/admin.mjs";
import {
  ME_TENANTS,
RECEIVER_VERSION,
  OTHER_TENANT_SUMMARY,
  RUN_99,
  RUN_99_ACCEPTANCE_RESULTS,
  RUN_99_FEEDBACK,
  RUN_99_FINDINGS,
  RUN_99_FIX_PROMPT,
  RUN_99_TELEMETRY,
  SKILLS,
  TENANT_CONFIG,
  TENANT_INVOICES,
  TENANT_KPIS,
  TENANT_MEMBERS,
  TENANT_PERSONAS,
  TENANT_PROFILES,
  TENANT_PR_357,
  TENANT_REPOS,
  TENANT_RUNS,
  TENANT_SECRETS,
  TENANT_SKILLS,
  TENANT_SUMMARY,
  TENANT_THEMES,
  goalsForTenant,
  initiativesForTenant,
  tenantAuditFixture,
  tenantPrFixPrompt,
  tenantPrsFixture,
  tenantReportFixture,
  tenantTicketsFixture,
} from "./fixtures/tenant.mjs";

function eventPage(runID, events = []) {
  return (query) => {
    const after = Number(query.get("after") || 0);
    const limit = Number(query.get("limit") || 50);
    const remaining = events.filter((event) => event.sequence > after);
    const page = remaining.slice(0, limit);
    return { run_id: runID, events: page, next_cursor: page.at(-1)?.sequence ?? after, has_more: remaining.length > page.length };
  };
}

const eventFixture = (scope, stage) => [
  { sequence: 1, event_id: "expert-start", span_id: "expert", kind: "expert", status: "running", scope, stage, name: "deep", recorded_at: "2026-09-01T12:01:00Z" },
  { sequence: 2, event_id: "tool-done", span_id: "tool", parent_span_id: "expert", kind: "tool_call", status: "passed", scope, stage, name: "read_file", recorded_at: "2026-09-01T12:01:01Z" },
  { sequence: 3, event_id: "expert-done", span_id: "expert", kind: "expert", status: "passed", scope, stage, name: "deep", recorded_at: "2026-09-01T12:01:02Z" },
];

export const ROUTES = new Map([
  // --- Identity and catalogs ---------------------------------------
  ["/api/me/tenants", ME_TENANTS],
  ["/api/version", RECEIVER_VERSION],
  ["/api/skills", SKILLS],

  // --- Tenant console ----------------------------------------------
  // BOOP-341: the skills screen. `quota` drives the lens ceiling
  // warning; `skills` is empty so the catalog panel renders nothing and
  // the spec's lens row is unambiguous.
  ["/api/tenants/acme/skills", TENANT_SKILLS],
  ["/api/tenants/acme/knowledge/learnings", { learnings: [] }],
  ["/api/tenants/acme/knowledge/rules", { approved: [], candidates: [] }],
  ["/api/tenants/acme/knowledge/risk-areas", { risk_areas: [] }],
  ["/api/tenants/acme/routing", {
    rules: [
      { event_type: "pull_request", profile_name: "review", enabled: true, platform_enabled: true, can_override: true, overridden: false, updated_at: "2026-09-01T12:00:00Z" },
      { event_type: "issue_comment", profile_name: "review", enabled: true, platform_enabled: true, can_override: true, overridden: false, updated_at: "2026-09-01T12:00:00Z" },
      { event_type: "issues", profile_name: "triage", enabled: false, platform_enabled: false, can_override: false, overridden: false, updated_at: "2026-09-01T12:00:00Z" },
    ],
  }],
  ["/api/tenants/acme", TENANT_SUMMARY],
  ["/api/tenants/acme/config", TENANT_CONFIG],
  ["/api/tenants/acme/kpis", TENANT_KPIS],
  ["/api/tenants/acme/runs", TENANT_RUNS],
  ["/api/tenants/acme/runs/run-99", RUN_99],
  // BOOP-479 + BOOP-556 (#1066): Summary is the default tab on run open,
  // so this slice belongs to the open-time set alongside /summary,
  // /findings, and /telemetry.
  ["/api/tenants/acme/runs/run-99/acceptance-results", RUN_99_ACCEPTANCE_RESULTS],
  ["/api/tenants/acme/runs/run-99/findings", RUN_99_FINDINGS],
  ["/api/tenants/acme/runs/run-99/telemetry", RUN_99_TELEMETRY],
  ["/api/tenants/acme/runs/run-99/events", eventPage("run-99", [
    { sequence: 1, event_id: "expert-start", span_id: "expert", kind: "expert", status: "running", scope: "sniff", stage: "narrate", name: "deep", recorded_at: "2026-09-01T12:01:00Z" },
    { sequence: 2, event_id: "model-done", span_id: "model", parent_span_id: "expert", kind: "model_call", status: "passed", scope: "sniff", stage: "narrate", name: "openrouter", recorded_at: "2026-09-01T12:01:01Z" },
    { sequence: 3, event_id: "tool-done", span_id: "tool", parent_span_id: "model", kind: "tool_call", status: "passed", scope: "sniff", stage: "narrate", name: "read_file", recorded_at: "2026-09-01T12:01:02Z" },
    { sequence: 4, event_id: "expert-done", span_id: "expert", kind: "expert", status: "passed", scope: "sniff", stage: "narrate", name: "deep", recorded_at: "2026-09-01T12:01:03Z" },
  ])],
  ["/api/tenants/acme/runs/run-99/lifecycle", {
    run_id: "run-99",
    status: "succeeded",
    waypoints: [
      { key: "received", label: "Received", state: "completed", at: "2026-09-01T12:00:00Z" },
      { key: "routed", label: "Routed", state: "completed", at: "2026-09-01T12:00:01Z" },
      { key: "job_submitted", label: "Job submitted", state: "completed", at: "2026-09-01T12:00:02Z" },
      { key: "running", label: "Running", state: "completed", at: "2026-09-01T12:00:05Z" },
      { key: "completed", label: "Completed", state: "completed", at: "2026-09-01T12:02:00Z" },
    ],
  }],
  ["/api/tenants/acme/runs/run-99/events/model/detail", { span_id: "model", state: "available", reasoning: "Checked the changed call sites before the review.", message: "The review found a validation issue.", redacted: false, truncated: false }],
  ["/api/tenants/acme/runs/run-99/events/tool/detail", { span_id: "tool", state: "available", input: "src/example.ts", output: "Read 12 lines.", redacted: false, truncated: false }],
  ["/api/tenants/acme/runs/run-99/feedback", RUN_99_FEEDBACK],
  ["/api/tenants/acme/runs/run-99/fix-prompt", RUN_99_FIX_PROMPT],
  ["/api/tenants/acme/prs", tenantPrsFixture],
  // BOOP-129: the one-fetch PR aggregate. The path segments are the
  // PR's owner/repo, not the tenant slug.
  ["/api/tenants/acme/prs/qubitquilt/boop/357", TENANT_PR_357],
  // BOOP-482: function-valued so the dialog's state filter narrows the
  // prompt and its counts the way the receiver's query does.
  ["/api/tenants/acme/prs/qubitquilt/boop/357/fix-prompt", tenantPrFixPrompt],
  ["/api/tenants/acme/audit", tenantAuditFixture],
  ["/api/tenants/acme/repos", TENANT_REPOS],
  ["/api/tenants/acme/members", TENANT_MEMBERS],
  ["/api/tenants/acme/secrets", TENANT_SECRETS],
  ["/api/tenants/acme/personas", TENANT_PERSONAS],
  ["/api/tenants/acme/profiles", TENANT_PROFILES],
  ["/api/tenants/acme/invoices", TENANT_INVOICES],
  ["/api/tenants/acme/themes", TENANT_THEMES],
  ["/api/tenants/acme/initiatives", () => ({ initiatives: initiativesForTenant("acme") })],
  ["/api/tenants/acme/goals", () => ({ goals: goalsForTenant("acme") })],
  ["/api/tenants/acme/tickets", (query) => tenantTicketsFixture(query, "acme")],
  ["/api/tenants/acme/reports/by-model", tenantReportFixture("by-model")],
  ["/api/tenants/acme/reports/by-skill", tenantReportFixture("by-skill")],
  ["/api/tenants/acme/reports/by-user", tenantReportFixture("by-user")],
  ["/api/tenants/acme/reports/by-repo", tenantReportFixture("by-repo")],

  // The second membership in the multi-workspace identity fixture. The
  // switcher navigates to `/t/other-workspace/home`; without these the
  // shell would render notFound() and the navigation spec would only
  // prove the URL moved, not that the workspace loaded.
  ["/api/tenants/other-workspace", OTHER_TENANT_SUMMARY],
  ["/api/tenants/other-workspace/config", TENANT_CONFIG],
  ["/api/tenants/other-workspace/kpis", TENANT_KPIS],
  ["/api/tenants/other-workspace/runs", TENANT_RUNS],
  ["/api/tenants/other-workspace/prs", tenantPrsFixture],
  ["/api/tenants/other-workspace/profiles", TENANT_PROFILES],
  ["/api/tenants/other-workspace/initiatives", () => ({ initiatives: initiativesForTenant("other-workspace") })],
  ["/api/tenants/other-workspace/goals", () => ({ goals: goalsForTenant("other-workspace") })],
  ["/api/tenants/other-workspace/tickets", (query) => tenantTicketsFixture(query, "other-workspace")],

  // --- Admin: tenants ----------------------------------------------
  ["/api/admin/tenants", ADMIN_TENANTS],
  // BOOP-43: the tenant-detail page's data. The server component fetches
  // the summary; each tab fetches its own slice through the same-origin
  // proxy. Every shape is the admin mirror of the tenant-side response.
  ["/api/admin/tenants/acme", TENANT_SUMMARY],
  ["/api/admin/tenants/acme/kpis", TENANT_KPIS],
  ["/api/admin/tenants/acme/runs", ADMIN_TENANT_RUNS],
  ["/api/admin/tenants/acme/audit", tenantAuditFixture],
  ["/api/admin/tenants/acme/config", TENANT_CONFIG],
  ["/api/admin/tenants/acme/repos", ADMIN_TENANT_REPOS],
  ["/api/admin/tenants/acme/members", ADMIN_TENANT_MEMBERS],
  ["/api/admin/tenants/acme/reports/by-model", tenantReportFixture("by-model")],
  ["/api/admin/tenants/acme/reports/by-skill", tenantReportFixture("by-skill")],
  ["/api/admin/tenants/acme/reports/by-user", tenantReportFixture("by-user")],
  ["/api/admin/tenants/acme/reports/by-repo", tenantReportFixture("by-repo")],

  // --- Admin: metrics ----------------------------------------------
  // BOOP-141: the kpis alias predates the /api/admin/metrics block and
  // stays for the older path.
  ["/api/admin/metrics/kpis", ADMIN_METRICS_KPIS],
  ["/api/admin/metrics", ADMIN_METRICS],
  ["/api/admin/metrics/series", ADMIN_SERIES],
  ["/api/admin/metrics/by-tenant", ADMIN_BY_TENANT],
  ["/api/admin/metrics/models", ADMIN_MODEL_MIX],

  // --- Admin: audit and billing ------------------------------------
  // BOOP-44: function-valued so the page's actor / action / target
  // filters narrow against the fixture the same way the receiver does.
  ["/api/admin/audit", adminAuditFixture],
  // One tenant with a spend over its budget, so the table's
  // over-budget treatment is visible.
  ["/api/admin/billing", ADMIN_BILLING],

  // --- Admin: platform settings ------------------------------------
  // BOOP-354: two rows for the same key (tenant-wide and a repo
  // override) plus an unknown key, so every identity column renders.
  ["/api/admin/settings/flags", ADMIN_FLAGS],
  // BOOP-44 / BOOP-87: a row here is a list entry, not a sign-in grant.
  ["/api/admin/settings/admins", ADMIN_ADMINS],
  // BOOP-44 D8: one configured secret and one the receiver booted
  // without.
  ["/api/admin/settings/secret-rotation", ADMIN_SECRET_ROTATION],
  // BOOP-44 / BOOP-48: the persona preview picker.
  ["/api/admin/personas", ADMIN_PERSONAS],
  // BOOP-548 (#1058): platform runner profile registry.
  ["/api/admin/profiles", ADMIN_PROFILES],

  // --- Admin: retrospectives and runs -------------------------------
  // BOOP-103: carries both guard fields (sampled_runs_by_stratum and
  // population_claim_supported) so the page renders the shape a live
  // receiver produces.
  ["/api/admin/retrospectives", adminRetrospectivesFixture],
  // BOOP-133: the global runs surface, narrowed by the same query
  // parameters the page forwards.
  ["/api/admin/runs", adminRunsQuery],
  ["/api/admin/runs/run-staged-1", ADMIN_RUN_STAGED],
  ["/api/admin/runs/run-legacy-1", ADMIN_RUN_LEGACY],
  ...["run-staged-1", "run-legacy-1", "run-live-1", "run-fallback-1"].map((id) => [
    `/api/admin/runs/${id}/events`, eventPage(id, id === "run-staged-1" ? eventFixture("", "deep") : []),
  ]),
  ...["run-staged-1", "run-legacy-1", "run-live-1", "run-fallback-1"].map((id) => [
    `/api/admin/runs/${id}/lifecycle`,
    {
      run_id: id,
      status: id === "run-live-1" ? "running" : "succeeded",
      waypoints: [
        { key: "received", label: "Received", state: "completed", at: "2026-09-01T12:00:00Z", payload: { event_type: "pull_request", hmac_outcome: "verified" } },
        { key: "routed", label: "Routed", state: "completed", at: "2026-09-01T12:00:01Z", payload: { facet: "review" } },
        { key: "job_submitted", label: "Job submitted", state: "completed", at: "2026-09-01T12:00:02Z", payload: { run_id: id } },
        id === "run-live-1"
          ? { key: "running", label: "Running", state: "current", at: "2026-09-01T12:00:05Z", payload: { stage_count: 1 } }
          : { key: "completed", label: "Completed", state: "completed", at: "2026-09-01T12:02:00Z", payload: { duration_ms: 115000 } },
      ],
    },
  ]),
  ["/api/admin/retro-themes", ADMIN_RETRO_THEMES],
]);
