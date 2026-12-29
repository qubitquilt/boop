// Syncs hosted review context (persona, skills, models, flags, approved
// mined rules, and repo learnings) from GET /api/tenants/{id}/review-context
// into runner env overrides for local reviews. Supports --offline and
// automatic offline fallback when unauthenticated.

import path from "node:path";

import { buildQuery, type BoopCliClient } from "./client.ts";
import { isSessionExpired, type SessionData } from "./session.ts";

export interface MinedRulePayload {
  id: number;
  rule_body: string;
  source_prs: number[];
  confidence: number;
  approved: boolean;
}

export interface RepoLearningPayload {
  owner: string;
  repo: string;
  body: string;
  revision: number;
}

export interface TenantReviewContext {
  tenant_id: string;
  persona_json?: string;
  persona_addendum_json?: string;
  persona_slug?: string;
  skills_json?: string;
  skill_quota?: string;
  skills_tier_min?: string;
  default_skill_set_json?: string;
  custom_skills_json?: string;
  packet_set_json?: string;
  models_json?: string;
  model_routing_json?: string;
  pr_type_experts_json?: string;
  feature_flags_json?: string;
  approved_mined_rules: MinedRulePayload[];
  repo_learnings?: RepoLearningPayload | null;
}

export function reviewContextToEnv(
  ctx: TenantReviewContext,
  opts: { workdir: string; modelOverride?: string | null },
): Record<string, string> {
  const env: Record<string, string> = {};
  if (ctx.persona_json) env.BOOP_PERSONA_JSON = ctx.persona_json;
  if (ctx.persona_addendum_json) env.BOOP_PERSONA_ADDENDUM_JSON = ctx.persona_addendum_json;
  if (ctx.persona_slug) env.BOOP_PERSONA_SLUG = ctx.persona_slug;
  if (ctx.skills_json) env.BOOP_SKILLS_JSON = ctx.skills_json;
  if (ctx.skill_quota) env.BOOP_SKILL_QUOTA = ctx.skill_quota;
  if (ctx.skills_tier_min) env.BOOP_SKILLS_TIER_MIN = ctx.skills_tier_min;
  if (ctx.default_skill_set_json) env.BOOP_DEFAULT_SKILL_SET_JSON = ctx.default_skill_set_json;
  if (ctx.custom_skills_json) env.BOOP_CUSTOM_SKILLS_JSON = ctx.custom_skills_json;
  if (ctx.packet_set_json) env.BOOP_PACKET_SET_JSON = ctx.packet_set_json;
  if (ctx.models_json && !opts.modelOverride) env.BOOP_MODELS_JSON = ctx.models_json;
  if (ctx.model_routing_json && !opts.modelOverride) env.BOOP_MODEL_ROUTING_JSON = ctx.model_routing_json;
  if (ctx.pr_type_experts_json) env.BOOP_PR_TYPE_EXPERTS_JSON = ctx.pr_type_experts_json;
  if (ctx.feature_flags_json) env.BOOP_FEATURE_FLAGS_JSON = ctx.feature_flags_json;

  env.BOOP_LOCAL_MINED_RULES_JSON = JSON.stringify(
    ctx.approved_mined_rules.map((r) => ({
      id: r.id,
      tenant_id: ctx.tenant_id,
      rule_body: r.rule_body,
      source_prs: r.source_prs ?? [],
      confidence: r.confidence ?? 0,
    })),
  );

  if (ctx.repo_learnings) {
    env.BOOP_LOCAL_LEARNINGS_JSON = JSON.stringify({
      body: ctx.repo_learnings.body,
      revision: ctx.repo_learnings.revision,
    });
    env.BOOP_LEARNINGS_FILE = path.join(opts.workdir, "learnings.md");
  } else {
    env.BOOP_LOCAL_LEARNINGS_JSON = "null";
  }

  return env;
}

export async function fetchRemoteReviewContext(opts: {
  client: BoopCliClient | null;
  session: SessionData | null;
  tenantId: string | undefined;
  owner: string;
  repo: string;
  offline: boolean;
  stderr: (line: string) => void;
}): Promise<TenantReviewContext | null> {
  if (opts.offline) {
    return null;
  }
  if (!opts.session || isSessionExpired(opts.session.expires_at) || !opts.tenantId || !opts.client) {
    opts.stderr("boop: not logged in; running local review in offline mode");
    return null;
  }
  const qs = buildQuery({ owner: opts.owner, repo: opts.repo });
  try {
    return await opts.client.requestJson<TenantReviewContext>(
      "GET",
      `/api/tenants/${encodeURIComponent(opts.tenantId)}/review-context${qs}`,
      { authMode: "tenant" },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    opts.stderr(`boop: failed to fetch remote review context (${msg}); continuing in offline mode`);
    return null;
  }
}
