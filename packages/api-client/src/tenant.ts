/**
 * BOOP-37: the tenant-UI fetcher surface.
 *
 * The runtime stays BoopApiClient (client.ts) — same-origin
 * relative URLs, cookie-forwarding auth, BoopApiError. This
 * module adds the typed wrappers the tenant screens call
 * that are not already on the class, plus the auth helpers
 * (the login redirect URL builder the login page needs).
 * Everything rides the /api + /auth rewrites, so the
 * browser never talks to the receiver directly.
 */

import type { components } from "./types.gen.ts";
import { BoopApiClient } from "./client.ts";

export { BoopApiError } from "./client.ts";
export type { components, operations } from "./types.gen.ts";
import type { operations } from "./types.gen.ts";
export type { Me } from "./client.ts";

// Convenience aliases over the generated shapes.
export type TenantSummary = components["schemas"]["TenantSummary"];
export type TenantConfig = components["schemas"]["TenantConfig"];
export type TenantRun = components["schemas"]["TenantRun"];
export type TenantRunsResponse = components["schemas"]["TenantRunsResponse"];
export type TenantPRDetailResponse = components["schemas"]["TenantPRDetailResponse"];
export type TenantPRDetailPR = components["schemas"]["TenantPRDetailPR"];
export type TenantPRFinding = components["schemas"]["TenantPRFinding"];
export type PRFindingsRollup = components["schemas"]["PRFindingsRollup"];
export type PRTelemetryRollup = components["schemas"]["PRTelemetryRollup"];
export type TenantRunTelemetry = components["schemas"]["TenantRunTelemetryResponse"];
export type TenantFinding = components["schemas"]["TenantFinding"];
export type TenantFindingsResponse = components["schemas"]["TenantFindingsResponse"];
export type TenantRunSummary = components["schemas"]["TenantRunSummary"];
export type FeedbackListResponse = components["schemas"]["FeedbackListResponse"];
export type ReviewFeedback = components["schemas"]["ReviewFeedback"];
export type TenantKpi = components["schemas"]["TenantKpi"];
export type PRsResponse = components["schemas"]["PRsResponse"];
export type OnDemandReviewResponse = components["schemas"]["OnDemandReviewResponse"];
export type MeTenantsResponse = components["schemas"]["MeTenantsResponse"];
export type ModelTestResponse = components["schemas"]["ModelTestResponse"];
export type SkillsResponse = components["schemas"]["SkillsResponse"];
export type TenantSkillsResponse = operations["listTenantSkills"]["responses"][200]["content"]["application/json"];
export type RunnerProfile = components["schemas"]["RunnerProfile"];
export type ProfilesResponse = components["schemas"]["ProfilesResponse"];
export type TenantSecretsResponse = components["schemas"]["TenantSecretsResponse"];
export type TenantSecretStamp = components["schemas"]["TenantSecretStamp"];
export type ProviderSlot = components["schemas"]["ProviderSlot"];
export type ProviderKind = components["schemas"]["ProviderKind"];
export type ProviderProtocol = components["schemas"]["ProviderProtocol"];
export type TenantProviderProfileStamp = components["schemas"]["TenantProviderProfileStamp"];
export type TenantProviderProfilesResponse = components["schemas"]["TenantProviderProfilesResponse"];
export type TenantProviderProfilePutRequest = components["schemas"]["TenantProviderProfilePutRequest"];
export type ThemeState = components["schemas"]["ThemeState"];
export type Theme = components["schemas"]["Theme"];
export type TenantThemesResponse = components["schemas"]["TenantThemesResponse"];
export type KnowledgeEntry = components["schemas"]["KnowledgeEntry"];
export type TenantThemeKnowledgeResponse = components["schemas"]["TenantThemeKnowledgeResponse"];
export type TenantThemeCreateRequest = components["schemas"]["TenantThemeCreateRequest"];
export type TenantThemeRenameRequest = components["schemas"]["TenantThemeRenameRequest"];
export type TenantThemeConfirmRequest = components["schemas"]["TenantThemeConfirmRequest"];
export type Ticket = components["schemas"]["Ticket"];
export type TicketSource = components["schemas"]["TicketSource"];
export type TicketState = components["schemas"]["TicketState"];
export type TicketAdoption = components["schemas"]["TicketAdoption"];
export type TriageOutcome = components["schemas"]["TriageOutcome"];
export type TriageVerdict = components["schemas"]["TriageVerdict"];
export type TenantTicketsResponse = components["schemas"]["TenantTicketsResponse"];
export type TenantTicketDetailResponse = components["schemas"]["TenantTicketDetailResponse"];
export type TenantTicketAdoptRequest = components["schemas"]["TenantTicketAdoptRequest"];
export type TenantTicketAdoptResponse = components["schemas"]["TenantTicketAdoptResponse"];
export type Initiative = components["schemas"]["Initiative"];
export type CreateInitiativeRequest = components["schemas"]["CreateInitiativeRequest"];
export type UpdateInitiativeRequest = components["schemas"]["UpdateInitiativeRequest"];
export type TenantInitiativesResponse = components["schemas"]["TenantInitiativesResponse"];
export type GoalState = components["schemas"]["GoalState"];
export type CriterionDimension = components["schemas"]["CriterionDimension"];
export type GoalCriterion = components["schemas"]["GoalCriterion"];
export type GoalCriterionInput = components["schemas"]["GoalCriterionInput"];
export type Goal = components["schemas"]["Goal"];
export type CreateGoalRequest = components["schemas"]["CreateGoalRequest"];
export type UpdateGoalRequest = components["schemas"]["UpdateGoalRequest"];
export type TenantGoalsResponse = components["schemas"]["TenantGoalsResponse"];
export type AcceptanceResult = components["schemas"]["AcceptanceResult"];
export type TenantAcceptanceResultsResponse = components["schemas"]["TenantAcceptanceResultsResponse"];
export type MergeRecord = components["schemas"]["MergeRecord"];
export type TenantMergeRecordsResponse = components["schemas"]["TenantMergeRecordsResponse"];
export type PlanStatus = components["schemas"]["PlanStatus"];
export type PlanItemState = components["schemas"]["PlanItemState"];
export type PlanProposedTheme = components["schemas"]["PlanProposedTheme"];
export type PlanItem = components["schemas"]["PlanItem"];
export type PlanThemeGroup = components["schemas"]["PlanThemeGroup"];
export type Plan = components["schemas"]["Plan"];
export type RecordPlanItemInput = components["schemas"]["RecordPlanItemInput"];
export type RecordPlanRequest = components["schemas"]["RecordPlanRequest"];
export type TenantGoalPlanResponse = { plan: Plan | null };
export type CreateTicketRequest = components["schemas"]["CreateTicketRequest"];
export type TicketLineageSummary = components["schemas"]["TicketLineageSummary"];
export type KickoffPlanResponse = components["schemas"]["KickoffPlanResponse"];
export type RepoLearning = components["schemas"]["RepoLearning"];
export type PutRepoLearningRequest = components["schemas"]["PutRepoLearningRequest"];
export type TenantLearningsResponse = components["schemas"]["TenantLearningsResponse"];
export type MinedRule = components["schemas"]["MinedRule"];
export type TenantMinedRulesResponse = components["schemas"]["TenantMinedRulesResponse"];
export type RiskArea = components["schemas"]["RiskArea"];
export type TenantRiskAreasResponse = components["schemas"]["TenantRiskAreasResponse"];
export type TenantRoutingRule = components["schemas"]["TenantRoutingRule"];
export type PutTenantRoutingRequest = components["schemas"]["PutTenantRoutingRequest"];
export type TenantRoutingResponse = components["schemas"]["TenantRoutingResponse"];
export type ListTenantTicketsParams = NonNullable<
  operations["listTenantTickets"]["parameters"]["query"]
>;
export type TenantReposResponse = components["schemas"]["TenantReposResponse"];
export type TenantRepo = components["schemas"]["TenantRepo"];
export type OnboardTenantRepoResponse = components["schemas"]["OnboardTenantRepoResponse"];
export type TenantMembersResponse = components["schemas"]["TenantMembersResponse"];
export type TenantMember = components["schemas"]["TenantMember"];
export type TenantAuditResponse = components["schemas"]["TenantAuditResponse"];
export type RunStatus = components["schemas"]["RunStatus"];
export type TrackedPRReviewStatus = components["schemas"]["TrackedPRReviewStatus"];
export type FixPromptCounts = components["schemas"]["FixPromptCounts"];
export type TenantRunFixPromptResponse = components["schemas"]["TenantRunFixPromptResponse"];
export type TenantPRFixPromptResponse = components["schemas"]["TenantPRFixPromptResponse"];
// The filters, read off the operations' query parameters (the request
// contract) rather than the response's echo of them.
export type RunFixPromptInclude = NonNullable<
  NonNullable<operations["getTenantRunFixPrompt"]["parameters"]["query"]>["include"]
>;
export type PRFixPromptState = NonNullable<
  NonNullable<operations["getTenantPRFixPrompt"]["parameters"]["query"]>["state"]
>;

/**
 * tenantLoginURL builds the receiver OAuth entry point for
 * one tenant slug (BOOP-37). The login page's GitHub
 * button links here; the receiver's callback issues the
 * boop_session cookie and redirects to /t/<slug>/home.
 */
export function tenantLoginURL(slug: string): string {
  return `/auth/tenant/${encodeURIComponent(slug)}/login`;
}

/**
 * TenantApiClient is BoopApiClient plus the phase-12
 * tenant routes. Construct one per browser session (the
 * cookie rides automatically via credentials: "include").
 */
export class TenantApiClient extends BoopApiClient {
  /** GET /api/tenants/{id}/runs/{runID} — the detail header bar. */
  async getTenantRun(id: string, runId: string): Promise<TenantRun> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
    )) as TenantRun;
  }

  /** GET .../runs/{runID}/fix-prompt — one review's findings as an agent prompt (BOOP-481). Omitted include takes the receiver's default, actionable. */
  async getTenantRunFixPrompt(
    id: string,
    runId: string,
    include?: RunFixPromptInclude,
  ): Promise<TenantRunFixPromptResponse> {
    const query = include ? `?include=${encodeURIComponent(include)}` : "";
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/fix-prompt${query}`,
    )) as TenantRunFixPromptResponse;
  }

  /** GET /api/tenants/{id}/prs/{owner}/{repo}/{number} — the one-fetch PR detail (BOOP-122). */
  async getTenantPRDetail(id: string, owner: string, repo: string, number: number): Promise<TenantPRDetailResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`,
    )) as TenantPRDetailResponse;
  }

  /** GET .../prs/{owner}/{repo}/{number}/fix-prompt — the PR's findings across reviews as an agent prompt (BOOP-481). Omitted state takes the receiver's default, open. */
  async getTenantPRFixPrompt(
    id: string,
    owner: string,
    repo: string,
    number: number,
    state?: PRFixPromptState,
  ): Promise<TenantPRFixPromptResponse> {
    const query = state ? `?state=${encodeURIComponent(state)}` : "";
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/fix-prompt${query}`,
    )) as TenantPRFixPromptResponse;
  }

  /** GET .../runs/{runID}/findings — the findings tab. */
  async listTenantRunFindings(id: string, runId: string): Promise<TenantFindingsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/findings`,
    )) as TenantFindingsResponse;
  }

  /** GET .../runs/{runID}/telemetry — the telemetry tab. */
  async getTenantRunTelemetry(id: string, runId: string): Promise<TenantRunTelemetry> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/telemetry`,
    )) as TenantRunTelemetry;
  }

  /** POST .../runs/{runID}/feedback — record review feedback (BOOP-31). */
  async recordTenantFeedback(
    id: string,
    runId: string,
    body: components["schemas"]["FeedbackRequest"],
  ): Promise<ReviewFeedback> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/feedback`,
      body,
    )) as ReviewFeedback;
  }

  /** The run's curated review summary, without raw artifact access. */
  async getTenantRunSummary(id: string, runId: string): Promise<TenantRunSummary> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/summary`,
    )) as TenantRunSummary;
  }

  /** POST .../models/test — probe one OpenRouter model id. */
  async testTenantModel(id: string, model: string): Promise<ModelTestResponse> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/models/test`,
      { model },
    )) as ModelTestResponse;
  }

  /** GET /api/skills — the platform review-skill catalog. */
  async listSkills(): Promise<SkillsResponse> {
    return (await this.dispatchJSON("GET", "/api/skills")) as SkillsResponse;
  }

  /** GET /api/tenants/{id}/skills — the BOOP-49 resolved skill list (tier-filtered + ceiling). */
  async tenantSkills(id: string): Promise<TenantSkillsResponse> {
    return (await this.dispatchJSON("GET", `/api/tenants/${encodeURIComponent(id)}/skills`)) as TenantSkillsResponse;
  }

  /** GET /api/tenants/{id}/profiles — runner profiles available to this workspace (BOOP-548; read-only). */
  async listTenantProfiles(id: string): Promise<ProfilesResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/profiles`,
    )) as ProfilesResponse;
  }

  /** GET .../secrets — fingerprints + stamps only. */
  async listTenantSecrets(id: string): Promise<TenantSecretsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/secrets`,
    )) as TenantSecretsResponse;
  }

  /** PUT .../secrets/{kind} — encrypt + store; returns the new fingerprint. */
  async putTenantSecret(id: string, kind: string, value: string): Promise<TenantSecretStamp> {
    return (await this.dispatchJSON(
      "PUT",
      `/api/tenants/${encodeURIComponent(id)}/secrets/${encodeURIComponent(kind)}`,
      { value },
    )) as TenantSecretStamp;
  }

  /** GET .../providers — masked provider profiles. */
  async listTenantProviders(id: string): Promise<TenantProviderProfilesResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/providers`,
    )) as TenantProviderProfilesResponse;
  }

  /** PUT .../providers/{slot} — create or replace one profile. */
  async putTenantProvider(
    id: string,
    slot: ProviderSlot,
    input: TenantProviderProfilePutRequest,
  ): Promise<TenantProviderProfileStamp> {
    return (await this.dispatchJSON(
      "PUT",
      `/api/tenants/${encodeURIComponent(id)}/providers/${encodeURIComponent(slot)}`,
      input,
    )) as TenantProviderProfileStamp;
  }

  /** DELETE .../providers/{slot} — remove one profile. */
  async deleteTenantProvider(id: string, slot: ProviderSlot): Promise<void> {
    await this.dispatchJSON(
      "DELETE",
      `/api/tenants/${encodeURIComponent(id)}/providers/${encodeURIComponent(slot)}`,
    );
  }

  /** GET .../themes — the tenant's themes, proposals first. */
  async listTenantThemes(id: string): Promise<TenantThemesResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/themes`,
    )) as TenantThemesResponse;
  }

  /** GET .../themes/{themeId}/knowledge — one theme's knowledge entries, newest first. */
  async listTenantThemeKnowledge(
    id: string,
    themeId: string,
  ): Promise<TenantThemeKnowledgeResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/themes/${encodeURIComponent(themeId)}/knowledge`,
    )) as TenantThemeKnowledgeResponse;
  }

  /** POST .../themes — create a theme the tenant wrote. */
  async createTenantTheme(
    id: string,
    input: TenantThemeCreateRequest,
  ): Promise<Theme> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/themes`,
      input,
    )) as Theme;
  }

  /** PATCH .../themes/{themeId} — rename a theme. */
  async renameTenantTheme(
    id: string,
    themeId: string,
    input: TenantThemeRenameRequest,
  ): Promise<Theme> {
    return (await this.dispatchJSON(
      "PATCH",
      `/api/tenants/${encodeURIComponent(id)}/themes/${encodeURIComponent(themeId)}`,
      input,
    )) as Theme;
  }

  /** POST .../themes/{themeId}/confirm — confirm a proposal, with or without a name. */
  async confirmTenantTheme(
    id: string,
    themeId: string,
    input: TenantThemeConfirmRequest = {},
  ): Promise<Theme> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/themes/${encodeURIComponent(themeId)}/confirm`,
      input,
    )) as Theme;
  }

  /** POST .../themes/{themeId}/archive — retire a theme. */
  async archiveTenantTheme(id: string, themeId: string): Promise<Theme> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/themes/${encodeURIComponent(themeId)}/archive`,
    )) as Theme;
  }

  /** GET /api/tenants/{id}/tickets — list tickets with optional filters and keyset cursor. */
  async listTenantTickets(
    id: string,
    params?: ListTenantTicketsParams,
  ): Promise<TenantTicketsResponse> {
    const q = new URLSearchParams();
    if (params?.adopted !== undefined) q.set("adopted", String(params.adopted));
    if (params?.state) q.set("state", params.state);
    if (params?.source) q.set("source", params.source);
    if (params?.goal_id) q.set("goal_id", params.goal_id);
    if (params?.cursor) q.set("cursor", params.cursor);
    if (params?.limit !== undefined) q.set("limit", String(params.limit));
    const qs = q.toString();
    const suffix = qs ? `?${qs}` : "";
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/tickets${suffix}`,
    )) as TenantTicketsResponse;
  }

  /** GET /api/tenants/{id}/tickets/{ticketId} — one ticket with its adoption history. */
  async getTenantTicket(
    id: string,
    ticketId: string,
  ): Promise<TenantTicketDetailResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/tickets/${encodeURIComponent(ticketId)}`,
    )) as TenantTicketDetailResponse;
  }

  /** POST /api/tenants/{id}/tickets/{ticketId}/adopt — attach a ticket to a goal and optional theme. */
  async adoptTenantTicket(
    id: string,
    ticketId: string,
    body: TenantTicketAdoptRequest,
  ): Promise<TenantTicketAdoptResponse> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/tickets/${encodeURIComponent(ticketId)}/adopt`,
      body,
    )) as TenantTicketAdoptResponse;
  }

  /** GET /api/tenants/{id}/initiatives — list tenant initiatives. */
  async listTenantInitiatives(id: string): Promise<TenantInitiativesResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/initiatives`,
    )) as TenantInitiativesResponse;
  }

  /** POST /api/tenants/{id}/initiatives — create an initiative (max 1 level of nesting). */
  async createTenantInitiative(
    id: string,
    body: CreateInitiativeRequest,
  ): Promise<Initiative> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/initiatives`,
      body,
    )) as Initiative;
  }

  /** GET /api/tenants/{id}/initiatives/{initiativeId} — fetch one initiative. */
  async getTenantInitiative(
    id: string,
    initiativeId: string,
  ): Promise<Initiative> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/initiatives/${encodeURIComponent(initiativeId)}`,
    )) as Initiative;
  }

  /** PATCH /api/tenants/{id}/initiatives/{initiativeId} — update an initiative. */
  async updateTenantInitiative(
    id: string,
    initiativeId: string,
    body: UpdateInitiativeRequest,
  ): Promise<Initiative> {
    return (await this.dispatchJSON(
      "PATCH",
      `/api/tenants/${encodeURIComponent(id)}/initiatives/${encodeURIComponent(initiativeId)}`,
      body,
    )) as Initiative;
  }

  /** GET /api/tenants/{id}/goals — list tenant goals with criteria. */
  async listTenantGoals(id: string): Promise<TenantGoalsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/goals`,
    )) as TenantGoalsResponse;
  }

  /** POST /api/tenants/{id}/goals — create a goal with zero or more criteria. */
  async createTenantGoal(
    id: string,
    body: CreateGoalRequest,
  ): Promise<Goal> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/goals`,
      body,
    )) as Goal;
  }

  /** GET /api/tenants/{id}/goals/{goalId} — fetch one goal and its criteria. */
  async getTenantGoal(id: string, goalId: string): Promise<Goal> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}`,
    )) as Goal;
  }

  /** PATCH /api/tenants/{id}/goals/{goalId} — update a goal, its state, or its criteria. */
  async updateTenantGoal(
    id: string,
    goalId: string,
    body: UpdateGoalRequest,
  ): Promise<Goal> {
    return (await this.dispatchJSON(
      "PATCH",
      `/api/tenants/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}`,
      body,
    )) as Goal;
  }

  /** GET /api/tenants/{id}/goals/{goalId}/acceptance-results — latest result per goal criterion (BOOP-556). */
  async getTenantGoalAcceptanceResults(
    id: string,
    goalId: string,
  ): Promise<TenantAcceptanceResultsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}/acceptance-results`,
    )) as TenantAcceptanceResultsResponse;
  }

  /** GET /api/tenants/{id}/runs/{runID}/acceptance-results — results of one run's verdict (BOOP-556). */
  async getTenantRunAcceptanceResults(
    id: string,
    runID: string,
  ): Promise<TenantAcceptanceResultsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/runs/${encodeURIComponent(runID)}/acceptance-results`,
    )) as TenantAcceptanceResultsResponse;
  }

  /** GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/acceptance-results — newest review's results (BOOP-556). */
  async getTenantPRAcceptanceResults(
    id: string,
    owner: string,
    repo: string,
    number: number,
  ): Promise<TenantAcceptanceResultsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/acceptance-results`,
    )) as TenantAcceptanceResultsResponse;
  }

  /** GET /api/tenants/{id}/prs/{owner}/{repo}/{number}/merge-records — durable merge attempts (BOOP-556). */
  async listTenantPRMergeRecords(
    id: string,
    owner: string,
    repo: string,
    number: number,
  ): Promise<TenantMergeRecordsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/prs/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/merge-records`,
    )) as TenantMergeRecordsResponse;
  }

  /** GET /api/tenants/{id}/goals/{goalId}/plan — latest durable development plan for a goal (BOOP-572). */
  async getTenantGoalPlan(
    id: string,
    goalId: string,
  ): Promise<TenantGoalPlanResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}/plan`,
    )) as TenantGoalPlanResponse;
  }

  /** POST /api/tenants/{id}/goals/{goalId}/plan — enqueue a durable planning run. */
  async kickoffTenantGoalPlan(
    id: string,
    goalId: string,
  ): Promise<KickoffPlanResponse> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/goals/${encodeURIComponent(goalId)}/plan`,
      {},
    )) as KickoffPlanResponse;
  }

  /** POST /api/tenants/{id}/tickets — author a new tenant ticket. */
  async createTenantTicket(
    id: string,
    body: CreateTicketRequest,
  ): Promise<Ticket> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/tickets`,
      body,
    )) as Ticket;
  }

  /** GET /api/tenants/{id}/knowledge/learnings — list repo learnings documents. */
  async listTenantLearnings(id: string): Promise<TenantLearningsResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/learnings`,
    )) as TenantLearningsResponse;
  }

  /** PUT /api/tenants/{id}/knowledge/learnings/{owner}/{repo} — update repo learnings. */
  async putTenantLearning(
    id: string,
    owner: string,
    repo: string,
    body: PutRepoLearningRequest,
  ): Promise<RepoLearning> {
    return (await this.dispatchJSON(
      "PUT",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/learnings/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      body,
    )) as RepoLearning;
  }

  /** GET /api/tenants/{id}/knowledge/rules — list approved and candidate mined rules. */
  async listTenantMinedRules(id: string): Promise<TenantMinedRulesResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/rules`,
    )) as TenantMinedRulesResponse;
  }

  /** POST /api/tenants/{id}/knowledge/rules/{ruleId}/approve — approve a mined rule. */
  async approveTenantMinedRule(id: string, ruleId: number): Promise<MinedRule> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/rules/${encodeURIComponent(String(ruleId))}/approve`,
      {},
    )) as MinedRule;
  }

  /** DELETE /api/tenants/{id}/knowledge/rules/{ruleId} — dismiss/delete a mined rule. */
  async deleteTenantMinedRule(id: string, ruleId: number): Promise<void> {
    await this.dispatchJSON(
      "DELETE",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/rules/${encodeURIComponent(String(ruleId))}`,
    );
  }

  /** GET /api/tenants/{id}/knowledge/risk-areas — list bug-prone risk areas. */
  async listTenantRiskAreas(id: string): Promise<TenantRiskAreasResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/knowledge/risk-areas`,
    )) as TenantRiskAreasResponse;
  }

  /** GET /api/tenants/{id}/routing — list effective event-to-profile routing rules. */
  async listTenantRouting(id: string): Promise<TenantRoutingResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/routing`,
    )) as TenantRoutingResponse;
  }

  /** PUT /api/tenants/{id}/routing/{eventType} — enable/disable a routing rule within bounds. */
  async putTenantRouting(
    id: string,
    eventType: string,
    body: PutTenantRoutingRequest,
  ): Promise<TenantRoutingRule> {
    return (await this.dispatchJSON(
      "PUT",
      `/api/tenants/${encodeURIComponent(id)}/routing/${encodeURIComponent(eventType)}`,
      body,
    )) as TenantRoutingRule;
  }

  /** GET .../repos — rows and onboarding state. */
  async listTenantRepos(id: string): Promise<TenantReposResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/repos`,
    )) as TenantReposResponse;
  }

  /** POST .../repos — onboard via the shared onboarding core. */
  async addTenantRepo(id: string, owner: string, name: string): Promise<OnboardTenantRepoResponse> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/repos`,
      { owner, name },
    )) as OnboardTenantRepoResponse;
  }

  /** POST .../repos/{owner}/{name}/resync — re-run the sync step. */
  async resyncTenantRepo(id: string, owner: string, name: string): Promise<TenantRepo> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/resync`,
    )) as TenantRepo;
  }

  /** DELETE .../repos/{owner}/{name} — remove from the allowlist. */
  async removeTenantRepo(id: string, owner: string, name: string): Promise<void> {
    await this.dispatchJSON(
      "DELETE",
      `/api/tenants/${encodeURIComponent(id)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    );
  }

  /** GET .../members — membership rows + profile. */
  async listTenantMembers(id: string): Promise<TenantMembersResponse> {
    return (await this.dispatchJSON(
      "GET",
      `/api/tenants/${encodeURIComponent(id)}/members`,
    )) as TenantMembersResponse;
  }

  /** POST .../members {login} — invite-by-login. */
  async inviteTenantMember(id: string, login: string): Promise<TenantMember> {
    return (await this.dispatchJSON(
      "POST",
      `/api/tenants/${encodeURIComponent(id)}/members`,
      { login },
    )) as TenantMember;
  }

  /** PATCH .../members/{userID} {role} — role change (last-admin guard server-side). */
  async setTenantMemberRole(id: string, userId: number, role: "admin" | "member"): Promise<TenantMember> {
    return (await this.dispatchJSON(
      "PATCH",
      `/api/tenants/${encodeURIComponent(id)}/members/${userId}`,
      { role },
    )) as TenantMember;
  }

  /** DELETE .../members/{userID} — remove (last-admin guard server-side). */
  async removeTenantMember(id: string, userId: number): Promise<void> {
    await this.dispatchJSON(
      "DELETE",
      `/api/tenants/${encodeURIComponent(id)}/members/${userId}`,
    );
  }
}
