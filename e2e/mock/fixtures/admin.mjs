/**
 * Admin-surface fixtures: the platform-wide runs, metrics, audit,
 * billing, settings, retrospectives, and the per-tenant mirrors the
 * tenant-detail tabs read.
 *
 * Shapes are transcribed from packages/api-client/src/types.gen.ts,
 * generated from apps/api/openapi.yaml.
 */

export function adminRunsFixture() {
  return [
    {
      id: "run-staged-1",
      owner: "qubitquilt",
      repo: "boop",
      pr_number: 357,
      facet: "review",
      commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
      base_ref: "main",
      review_number: 27,
      installation_id: 1,
      tenant_id: "acme",
      status: "succeeded",
      started_at: "2026-09-01T12:00:00Z",
      ended_at: "2026-09-01T12:05:00Z",
      duration_ms: 300000,
      created_at: "2026-09-01T12:00:00Z",
      updated_at: "2026-09-01T12:05:00Z",
      telemetry: {
        run_id: "run-staged-1",
        model: "claude-3-opus",
        provider: "anthropic",
        input_tokens: 4000,
        output_tokens: 2000,
        total_tokens: 6000,
        reasoning_tokens: 120,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.42,
        cost_prompt_usd: 0.2,
        cost_completion_usd: 0.22,
        cost_upstream_usd: 0.0,
        is_byok: false,
        server_tool_calls_executed: 0,
        server_tool_calls_requested: 0,
        step_count: 12,
        recorded_at: "2026-09-01T12:05:00Z",
      },
    },
    {
      id: "run-legacy-1",
      owner: "higharc",
      repo: "product",
      pr_number: 23929,
      facet: "review-autofix",
      commit_sha: "10ffe7f411000000000000000000000000000000",
      base_ref: "main",
      review_number: 1,
      installation_id: 2,
      status: "failed",
      failure_class: "json_parse_fail",
      started_at: "2026-09-01T11:00:00Z",
      ended_at: "2026-09-01T11:00:42Z",
      duration_ms: 42000,
      created_at: "2026-09-01T11:00:00Z",
      updated_at: "2026-09-01T11:01:00Z",
    },
  ];
}

export const ADMIN_TENANTS = {
  tenants: [
    {
      // The AdminTenantEntry contract shape (openapi.yaml /
      // types.gen.ts): the receiver's PlatformTenantEntry marshals
      // `id`, not `tenant_id`. A stale tenant_id-shaped fixture here
      // made every RunsFilters option and every TenantsTable row key
      // on undefined — the React key warning the console-error tests
      // intermittently catch.
      id: "acme",
      display_name: "Acme Corp",
      plan: "team",
      paused: false,
      repo_count: 128,
      created_at: "2026-01-04T09:12:00Z",
    },
  ],
};

export const ADMIN_TENANT_RUNS = {
  runs: adminRunsFixture(),
  cursor: null,
};

export const ADMIN_TENANT_REPOS = {
  repos: [
    {
      owner: "qubitquilt",
      name: "boop",
      default_branch: "main",
      onboarding_state: "ready",
      pvc_name: "boop-acme-qubitquilt-boop-pvc",
      lease_name: "boop-acme-qubitquilt-boop",
    },
    {
      owner: "higharc",
      name: "product",
      default_branch: "main",
      onboarding_state: "provisioning",
      pvc_name: "boop-acme-higharc-product-pvc",
      lease_name: "boop-acme-higharc-product",
    },
  ],
};

export const ADMIN_TENANT_MEMBERS = {
  members: [
    {
      user_id: 4242,
      role: "admin",
      github_login: "michaelruelas",
      created_at: "2026-01-04T09:12:00Z",
      last_seen_at: "2026-09-02T10:00:00Z",
    },
    {
      user_id: 5151,
      role: "member",
      github_login: "pug-friend",
      created_at: "2026-02-11T14:00:00Z",
    },
  ],
};

export const ADMIN_METRICS_KPIS = {
  runs_today: 12,
  success_rate: 0.92,
  cost_today: 3.4,
  queued_jobs: 0,
};

// BOOP-141: the home page's four cards read the real KPI block (the
// /api/admin/metrics route the receiver serves; the kpis alias above
// predates it and stays for the older path).
export const ADMIN_METRICS = {
  active_tenants: 4,
  runs_today: 12,
  success_rate: 0.92,
  cost_today: 3.4,
  mrr: 400,
  error_budget_pct: 74,
};

// Two points keep the chart's polyline non-empty, so an empty-chart
// regression is observable rather than a blank SVG that still passes a
// text check.
export const ADMIN_SERIES = {
  bucket: "day",
  from: "2026-08-02T00:00:00Z",
  to: "2026-09-01T00:00:00Z",
  points: [
    { ts: "2026-08-31T00:00:00Z", runs: 9, cost: 2.8, errors: 1, byok_pct: 20 },
    { ts: "2026-09-01T00:00:00Z", runs: 12, cost: 3.4, errors: 0, byok_pct: 25 },
  ],
};

export const ADMIN_BY_TENANT = {
  window: { from: "2026-08-02T00:00:00Z", to: "2026-09-01T00:00:00Z" },
  tenants: [
    {
      tenant_id: "acme",
      display_name: "Acme Corp",
      plan: "team",
      paused: false,
      runs: 16,
      cost: 41.2,
      errors: 3,
      byok_pct: 25,
    },
  ],
};

export const ADMIN_MODEL_MIX = {
  bucket: "model",
  from: "2026-08-02T00:00:00Z",
  to: "2026-09-01T00:00:00Z",
  buckets: [
    { model: "claude-3-opus", runs: 9, cost_usd: 3.6 },
    { model: "gpt-4o", runs: 3, cost_usd: 1.1 },
  ],
};

/**
 * Function-valued so the page's actor / action / target filters narrow
 * against the fixture the same way the receiver narrows a real query —
 * a static list would hide a broken filter behind a green assertion.
 */
export function adminAuditFixture(query) {
  const events = [
    {
      id: 1,
      action: "flag.update",
      actor: "admin:9001",
      target_type: "platform",
      target_id: "code_graph",
      occurred_at: "2026-09-02T09:00:00Z",
      details: '{"enabled":true}',
    },
    {
      id: 2,
      action: "tenant.pause",
      actor: "admin:9001",
      target_type: "tenant",
      target_id: "acme",
      occurred_at: "2026-09-02T09:30:00Z",
      details: "{}",
    },
  ];
  const actor = query.get("actor");
  const action = query.get("action");
  const target = query.get("target_id");
  return {
    events: events.filter(
      (e) =>
        (!actor || e.actor.includes(actor)) &&
        (!action || e.action === action) &&
        (!target || e.target_id.includes(target)),
    ),
  };
}

// BOOP-44: the billing overview. One tenant with a spend over its
// budget, so the table's over-budget treatment is visible.
export const ADMIN_BILLING = {
  tenants: [
    {
      tenant_id: "acme",
      display_name: "Acme Corp",
      plan: "team",
      plan_display_name: "Team",
      monthly_price_usd: 400,
      paused: false,
      reviews_today: 7,
      monthly_review_limit: 500,
      spend_this_month_usd: 41.2,
      monthly_budget_usd: 200,
      stripe_customer_id: "",
      stripe_subscription_id: "",
      stripe_status: "stubbed",
    },
  ],
};

// BOOP-354: the feature-flag admin page. Two rows for the same key (a
// tenant-wide row and a repo override) plus an unknown key, so a spec
// can assert every identity column renders.
export const ADMIN_FLAGS = {
  known_keys: ["code_graph", "code_history", "auto_fix", "learnings"],
  flags: [
    {
      tenant_id: "acme",
      repo_full_name: "",
      flag_key: "code_graph",
      enabled: true,
      rollout_pct: 100,
      updated_at: "2026-09-01T12:00:00Z",
    },
    {
      tenant_id: "acme",
      repo_full_name: "acme/boop",
      flag_key: "code_graph",
      enabled: false,
      rollout_pct: 100,
      updated_at: "2026-09-01T12:00:00Z",
    },
    {
      tenant_id: "acme",
      repo_full_name: "",
      flag_key: "not_a_runner_flag",
      enabled: true,
      rollout_pct: 50,
      updated_at: "2026-09-01T12:00:00Z",
    },
  ],
};

// BOOP-44: one managed list entry. BOOP-87: a row here is not a sign-in
// grant, so the page's "not used for sign-in" subtitle is the point —
// the table still identifies the row it holds.
export const ADMIN_ADMINS = {
  admins: [
    {
      oidc_sub: "4242",
      email: "michael@qubitquilt.dev",
      display_name: "Michael Ruelas",
      added_at: "2026-01-04T09:12:00Z",
      added_by: "bootstrap",
    },
    {
      oidc_sub: "",
      email: "ops@qubitquilt.dev",
      display_name: "Ops",
      added_at: "2026-02-01T10:00:00Z",
      added_by: "admin:4242",
    },
  ],
};

// BOOP-44 D8: one configured secret with a fingerprint and one the
// receiver booted without — the page must distinguish them.
export const ADMIN_SECRET_ROTATION = {
  secrets: [
    {
      name: "BOOP_SESSION_JWT_SECRET",
      configured: true,
      fingerprint: "ab12cd34ef56",
      last_rotated: "2026-08-01T00:00:00Z",
      source: "openbao",
    },
    {
      name: "BOOP_OPENROUTER_API_KEY",
      configured: false,
      source: "env",
    },
  ],
};

// BOOP-44 / BOOP-48: the persona preview picker.
export const ADMIN_PERSONAS = {
  personas: [
    {
      id: "plain-spoken",
      display_name: "Plain spoken",
      description: "Short sentences. No jargon.",
      tier_min: "solo",
    },
    {
      id: "warm-mentor",
      display_name: "Warm mentor",
      description: "Encouraging, never soft on a defect.",
      tier_min: "team",
    },
  ],
};

// BOOP-548 (#1058): platform runner profile registry.
export const ADMIN_PROFILES = {
  profiles: [
    {
      name: "review",
      engine: "opencode",
      token_permissions: {
        contents: "read",
        issues: "write",
        pull_requests: "write",
      },
      repository_scope: "repo",
      enabled_tools: [],
      job_deadline_seconds: 0,
      resource_class: "standard",
    },
    {
      name: "review-autofix",
      engine: "opencode",
      token_permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
      },
      repository_scope: "repo",
      enabled_tools: [],
      job_deadline_seconds: 0,
      resource_class: "standard",
    },
    {
      name: "triage",
      engine: "opencode",
      token_permissions: {
        contents: "read",
        metadata: "read",
        issues: "write",
      },
      repository_scope: "repo",
      enabled_tools: ["workflow:dispatch"],
      job_deadline_seconds: 600,
      resource_class: "light",
    },
    {
      name: "planning",
      engine: "opencode",
      token_permissions: {
        contents: "read",
        metadata: "read",
        issues: "read",
      },
      repository_scope: "repo",
      enabled_tools: ["workflow:dispatch"],
      job_deadline_seconds: 900,
      resource_class: "light",
    },
  ],
};

/**
 * BOOP-103: the retrospective admin surface. The response carries the
 * two guard fields for real (sampled_runs_by_stratum and
 * population_claim_supported) so the page renders the same way it does
 * against a live receiver — a mock that omitted them would let a page
 * that hides population figures pass against a shape the API never
 * produces. Function-valued for the stratum filter.
 */
export function adminRetrospectivesFixture(query) {
  const all = [
    {
      id: "retro-run-1",
      run_id: "run-1",
      tenant_id: "tenant-1",
      stratum: "baseline",
      window_seed: "2026-10-09T14",
      status: "succeeded",
      reviewed_owner: "qubitquilt",
      reviewed_repo: "boop",
      reviewed_pr: 233,
      reviewed_sha: "abcdef1234567890",
      findings_total: 17,
      true_positives: 11,
      false_positives: 3,
      severity_mismatch: 2,
      observations_count: 2,
      retro_cost_usd: 0.041,
      retro_input_tokens: 84210,
      retro_output_tokens: 6120,
      retro_duration_ms: 91234,
      model: "z-ai/glm-5.3-flash",
      started_at: "2026-10-09T14:00:00Z",
    },
    {
      id: "retro-run-2",
      run_id: "run-2",
      tenant_id: "tenant-1",
      stratum: "run_failed",
      window_seed: "2026-10-09T14",
      status: "failed",
      error: "node budget exhausted",
      reviewed_owner: "higharc",
      reviewed_repo: "product",
      reviewed_pr: 23929,
      reviewed_sha: "10ffe7f411",
      findings_total: 0,
      true_positives: 0,
      false_positives: 0,
      severity_mismatch: 0,
      observations_count: 0,
      retro_cost_usd: 0,
      retro_input_tokens: 0,
      retro_output_tokens: 0,
      started_at: "2026-10-09T14:05:00Z",
    },
  ];
  const stratum = query.get("stratum");
  return {
    retrospectives: stratum ? all.filter((r) => r.stratum === stratum) : all,
    sampled_runs_by_stratum: { baseline: 12, run_failed: 1 },
    population_claim_supported: false,
    window_seed: "2026-10-09T14",
  };
}

/**
 * BOOP-541: the live states the operator queue reads. Kept separate
 * from adminRunsFixture so the runs feed's own scenarios keep their two
 * historical rows; a status-filtered read includes these, the way the
 * real feed's status filter does.
 */
export function adminQueueFixture() {
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const base = {
    owner: "qubitquilt",
    repo: "boop",
    facet: "review",
    review_number: 1,
    installation_id: 1,
    tenant_id: "acme",
  };
  return [
    {
      ...base,
      id: "run-queue-old",
      pr_number: 410,
      commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      status: "queued",
      enqueued_at: ago(45),
      created_at: ago(45),
      updated_at: ago(45),
    },
    {
      ...base,
      id: "run-queue-new",
      pr_number: 411,
      commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      status: "queued",
      enqueued_at: ago(8),
      created_at: ago(8),
      updated_at: ago(8),
    },
    {
      ...base,
      id: "run-parked-1",
      pr_number: 412,
      commit_sha: "cccccccccccccccccccccccccccccccccccccccc",
      status: "parked",
      enqueued_at: ago(22),
      created_at: ago(22),
      updated_at: ago(22),
    },
    {
      ...base,
      id: "run-running-1",
      pr_number: 413,
      commit_sha: "dddddddddddddddddddddddddddddddddddddddd",
      status: "running",
      enqueued_at: ago(20),
      started_at: ago(12),
      created_at: ago(20),
      updated_at: ago(12),
    },
  ];
}

/**
 * BOOP-133: the global runs surface. Filtered server-side like the real
 * receiver: the page forwards ?status/?tenant/?owner/?repo into the
 * query, so the mock narrows the same way.
 */
export function adminRunsQuery(query) {
  let runs = adminRunsFixture();
  const status = query.get("status");
  if (status) runs = [...runs, ...adminQueueFixture()].filter((r) => r.status === status);
  const tenant = query.get("tenant");
  if (tenant) runs = runs.filter((r) => r.tenant_id === tenant);
  const owner = query.get("owner");
  if (owner) runs = runs.filter((r) => r.owner === owner);
  const repo = query.get("repo");
  if (repo) runs = runs.filter((r) => r.repo === repo);
  return { runs };
}

const STAGED_TELEMETRY = {
  run_id: "run-staged-1",
  model: "claude-3-opus",
  provider: "anthropic",
  input_tokens: 4000,
  output_tokens: 2000,
  total_tokens: 6000,
  reasoning_tokens: 120,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd: 0.42,
  cost_prompt_usd: 0.2,
  cost_completion_usd: 0.22,
  cost_upstream_usd: 0.0,
  is_byok: false,
  server_tool_calls_executed: 0,
  server_tool_calls_requested: 0,
  step_count: 12,
  recorded_at: "2026-09-01T12:05:00Z",
};

export const ADMIN_RUN_STAGED = {
  id: "run-staged-1",
  owner: "qubitquilt",
  repo: "boop",
  pr_number: 357,
  facet: "review",
  commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
  base_ref: "main",
  review_number: 27,
  installation_id: 1,
  tenant_id: "acme",
  status: "succeeded",
  started_at: "2026-09-01T12:00:00Z",
  ended_at: "2026-09-01T12:05:00Z",
  duration_ms: 300000,
  created_at: "2026-09-01T12:00:00Z",
  updated_at: "2026-09-01T12:05:00Z",
  telemetry: STAGED_TELEMETRY,
  stages: [
    {
      id: 1,
      run_id: "run-staged-1",
      scope: "",
      stage: "clone",
      status: "passed",
      attempts: 1,
      started_at: "2026-09-01T12:00:00Z",
      ended_at: "2026-09-01T12:01:00Z",
      duration_ms: 60000,
      meta: `{"depth":1}`,
    },
    // BOOP-415: a terminal stage with no ended_at — the bar must not
    // grow against Date.now(), and the e2e must not pass when the
    // component diff is reverted.
    {
      id: 3,
      run_id: "run-staged-1",
      scope: "",
      stage: "gate",
      status: "passed",
      attempts: 1,
      started_at: "2026-09-01T12:01:00Z",
      // no ended_at: terminal stage with no stamped duration
    },
    // BOOP-415: a stage with attempts=2 to exercise the plural label.
    {
      id: 4,
      run_id: "run-staged-1",
      scope: "",
      stage: "narrate",
      status: "failed",
      attempts: 2,
      started_at: "2026-09-01T12:01:30Z",
      ended_at: "2026-09-01T12:04:00Z",
      duration_ms: 150000,
    },
    {
      id: 2,
      run_id: "run-staged-1",
      scope: "",
      stage: "deep",
      status: "failed",
      attempts: 3,
      started_at: "2026-09-01T12:01:00Z",
      ended_at: "2026-09-01T12:04:00Z",
      duration_ms: 180000,
    },
  ],
  lens_telemetry: [
    {
      id: 1,
      run_id: "run-staged-1",
      lens: "deep",
      stage: "deep",
      model: "claude-3-opus",
      input_tokens: 3000,
      output_tokens: 1400,
      reasoning_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0.3,
      step_count: 7,
      recorded_at: "2026-09-01T12:05:00Z",
    },
    {
      id: 2,
      run_id: "run-staged-1",
      lens: "security",
      model: "claude-3-opus",
      input_tokens: 1000,
      output_tokens: 600,
      reasoning_tokens: 20,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0.12,
      step_count: 5,
      recorded_at: "2026-09-01T12:05:00Z",
    },
  ],
  artifacts: [
    {
      id: 1,
      run_id: "run-staged-1",
      kind: "diff",
      s3_key: "run-staged-1/diff.txt",
      size_bytes: 2048,
      sha256: "abc123def4567890",
      uploaded: true,
      created_at: "2026-09-01T12:01:00Z",
      // BOOP-372: the stage that produced the artifact.
      stage: "clone",
    },
    {
      id: 2,
      run_id: "run-staged-1",
      kind: "response",
      s3_key: "run-staged-1/review.json",
      size_bytes: 35,
      sha256: "0123456789abcdef",
      uploaded: true,
      created_at: "2026-09-01T12:04:00Z",
    },
    {
      // Uploaded per the fixture but registered as null (no bytes)
      // in RAW_ARTIFACTS, so selecting it 404s. The artifacts tab
      // has to surface that instead of a blank viewer.
      id: 3,
      run_id: "run-staged-1",
      kind: "log",
      s3_key: "run-staged-1/runner.log",
      size_bytes: 4096,
      sha256: "fedcba9876543210",
      uploaded: true,
      created_at: "2026-09-01T12:05:00Z",
    },
  ],
};

// The legacy run predates the stage / lens / artifact columns: the
// receiver serves empty slices, never null, and the detail page's
// degradation path depends on that.
export const ADMIN_RUN_LEGACY = {
  id: "run-legacy-1",
  owner: "higharc",
  repo: "product",
  pr_number: 23929,
  facet: "review-autofix",
  commit_sha: "10ffe7f411000000000000000000000000000000",
  base_ref: "main",
  review_number: 1,
  installation_id: 2,
  status: "failed",
  failure_class: "json_parse_fail",
  error: "summary parse failed",
  started_at: "2026-09-01T11:00:00Z",
  ended_at: "2026-09-01T11:00:42Z",
  duration_ms: 42000,
  created_at: "2026-09-01T11:00:00Z",
  updated_at: "2026-09-01T11:01:00Z",
  stages: [],
  lens_telemetry: [],
  artifacts: [],
};

// BOOP-139: the persisted-log bytes now come from the same-origin
// /api/admin/runs/{id}/logs/raw route; there is no presign fixture.

export const ADMIN_RETRO_THEMES = {
  themes: [
    {
      signature: "kill-filter.over-reject.no-anchor",
      subsystem: "kill_filter",
      first_seen_at: "2026-10-09T14:00:00Z",
      last_seen_at: "2026-10-09T14:00:00Z",
      occurrences: 12,
      distinct_runs: 9,
      runs_high: 3,
      runs_medium: 5,
      runs_low: 4,
      sample_claim: "9 of 34 rejected findings had no path:line anchor",
    },
  ],
  population_claim_supported: false,
  sampled_runs_by_stratum: { baseline: 12, run_failed: 1 },
};
