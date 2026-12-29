/**
 * Tenant-surface fixtures: the tenant console's summary, config,
 * settings documents, runs, PRs, audit trail, and report series.
 *
 * Shapes are transcribed from packages/api-client/src/types.gen.ts,
 * generated from apps/api/openapi.yaml. When a generated type changes,
 * these change with it — do not paper over drift by loosening a page
 * assertion.
 */

export const ME_TENANTS = {
  tenants: [{ id: "acme", slug: "acme", role: "admin" }],
};

// GET /api/version: the receiver's build stamp. Fixed test
// values — the mock stands in for a receiver image built from
// this stamp.
export const RECEIVER_VERSION = {
  version: "9.9.9-e2e",
  commit: "e2e0000000000000000000000000000000000001",
};

export const SKILLS = { skills: [] };

// BOOP-341: the tenant skills screen. `quota` drives the lens ceiling
// warning; `skills` is empty so the catalog panel renders nothing and
// the spec's lens row is unambiguous.
export const TENANT_SKILLS = {
  skills: [],
  plan: "free",
  quota: 3,
  eligible_count: 0,
};

export const TENANT_SUMMARY = {
  id: "acme",
  display_name: "Acme Corp",
  plan: "team",
  // Required by the billing page (summary.plan_limits.priority_class).
  plan_limits: {
    priority_class: "boop-medium",
    storage_quota_gb: 20,
    monthly_review_limit: 500,
  },
  paused: false,
  repo_count: 3,
  created_at: "2026-01-04T09:12:00Z",
};

// The multi-workspace identity switch adds `other-workspace` to
// `/api/me/tenants`. The switcher links there, and the shell renders
// `notFound()` when the tenant summary is missing, so the second
// membership carries a summary of its own. Everything else reuses the
// `acme` fixtures — the navigation spec is about the route, not about
// inventing a second tenant's data.
export const OTHER_TENANT_SUMMARY = {
  ...TENANT_SUMMARY,
  id: "other-workspace",
  display_name: "Other Workspace",
};

export const TENANT_KPIS = {
  reviews_today: 7,
  cost_this_month: 41.2,
  monthly_budget_usd: 200,
  success_rate: 0.94,
  active_members: 4,
};

export const TENANT_CONFIG = {
  tenant_id: "acme",
  persona: { display_name: "Boop" },
  // BOOP-48: the persona screen reads persona_id + the structured
  // addendum. Every slot is populated so the editor's rendering of vocab
  // pairs, forbidden-term chips, tone labels and the notes counter is
  // observable instead of hidden behind defaults.
  persona_id: "plain-spoken",
  persona_addendum: {
    vocabulary_overrides: [{ from: "utilize", to: "use" }],
    forbidden_terms: ["synergy"],
    tone_sliders: { humor: 1, formality: 0, verbosity: -1 },
    naming_conventions: "use camelCase for helpers",
    notes: "Lead with the finding.",
  },
  // BOOP-39: two stage overrides. The models screen renders every
  // MODEL_STAGES row regardless, so the fixture only needs enough to
  // prove the saved values carry through to the inputs.
  models: [
    { stage: "walkthrough", model: "anthropic/claude-3.5-sonnet", temperature: 0.2 },
    { stage: "experts:deep", model: "anthropic/claude-3-opus", max_tokens: 8000 },
  ],
  // BOOP-40: the budget screen's three fields.
  budget: { monthly_usd_cap: 200, alert_threshold_pct: 80, on_cap_behavior: "pause" },
  // A pinned digest makes the runner screen's mode line deterministic
  // ("pinned digest", not "tag" or "receiver default").
  runner_image: {
    repository: "ghcr.io/qubitquilt/boop-runner",
    tag: "stable",
    digest: "sha256:abc123def4567890",
  },
  runner_resources: {
    cpu_request: "500m",
    cpu_limit: "1000m",
    memory_request: "512Mi",
    memory_limit: "2Gi",
    active_deadline_seconds: 3600,
  },
  // The setup screen stringifies the stored object into its editor; a
  // valid manifest lets the Validate path prove "Manifest is valid."
  setup_manifest: {
    version: 1,
    env: { NODE_OPTIONS: "--max-old-space-size=4096" },
    setup: [
      {
        name: "deps",
        run: "npm ci",
        cache_key_files: ["package-lock.json"],
        timeout: 300000,
      },
    ],
    test: [{ name: "unit", run: "npm test", depends_on: ["deps"] }],
  },
  // BOOP-341: one saved lens so the skills page renders a row with its
  // model and temperature inputs. The temperature is fractional on
  // purpose — the e2e spec retypes it keystroke by keystroke to pin the
  // editor's raw-text buffer.
  custom_skills: [{ name: "perf-lens", prompt: "check allocation paths", temperature: 0.25 }],
  updated_at: "2026-09-02T10:00:00Z",
  updated_by: "user:4242",
};

// BOOP-41: one ready repo and one still provisioning — the table's
// badge mapping differs for the two.
export const TENANT_REPOS = {
  repos: [
    {
      owner: "qubitquilt",
      name: "boop",
      default_branch: "main",
      lfs_enabled: false,
      onboarding_state: "ready",
      last_synced_at: "2026-09-02T09:30:00Z",
      last_synced_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    },
    {
      owner: "higharc",
      name: "product",
      default_branch: "main",
      lfs_enabled: true,
      onboarding_state: "provisioning",
    },
  ],
};

// Exactly one admin on purpose: the members screen's last-admin guard
// disables that row's role select and Remove button, and a fixture with
// two admins would leave the guard untestable.
export const TENANT_MEMBERS = {
  members: [
    {
      user_id: 4242,
      login: "michaelruelas",
      role: "admin",
      created_at: "2026-01-04T09:12:00Z",
      last_seen_at: "2026-09-02T10:00:00Z",
    },
    {
      user_id: 5151,
      login: "pug-friend",
      role: "member",
      created_at: "2026-02-11T14:00:00Z",
    },
  ],
};

export const TENANT_SECRETS = {
  secrets: [
    {
      kind: "openrouter",
      fingerprint: "9f2c1a7b3d4e",
      rotated_at: "2026-09-02T10:00:00Z",
      updated_by: "user:4242",
    },
  ],
};

export const TENANT_PERSONAS = {
  plan: "team",
  personas: [
    {
      id: "plain-spoken",
      display_name: "Plain spoken",
      description: "Short sentences. No jargon. The finding first.",
      tier_min: "free",
    },
    {
      id: "warm-mentor",
      display_name: "Warm mentor",
      description: "Encouraging, but never soft on a real defect.",
      tier_min: "team",
    },
  ],
};

// BOOP-548 (#1058): runner profiles available to this workspace (read-only).
export const TENANT_PROFILES = {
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

export const TENANT_INVOICES = { invoices: [] };

export const TENANT_THEMES = {
  themes: [
    {
      id: "theme-billing",
      title: "Billing",
      description: "Invoices and monthly usage tracking",
      state: "confirmed",
      entry_count: 2,
      created_at: "2026-11-17T09:00:00Z",
      updated_at: "2026-11-17T09:00:00Z",
    },
    {
      id: "theme-auth",
      title: "Authentication",
      description: "Sessions and sign-in flows",
      state: "confirmed",
      entry_count: 1,
      created_at: "2026-11-17T09:00:00Z",
      updated_at: "2026-11-17T09:00:00Z",
    },
  ],
};

export const TENANT_TICKETS = [
  {
    id: "tkt-482",
    source: "github_issue",
    external_id: "qubitquilt/boop#482",
    state: "not_run",
    title: "Billing invoices are wrong",
    body: "Invoice totals double count workspace discounts.",
    body_digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    url: "https://github.com/qubitquilt/boop/issues/482",
    owner: "qubitquilt",
    repo: "boop",
    number: 482,
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
  },
  {
    id: "tkt-lin-19",
    source: "linear_issue",
    external_id: "LIN-19",
    state: "planned",
    title: "Add SSO callback validation",
    body: "Reject callback requests with mismatched state parameters.",
    body_digest: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    goal_id: "goal-sso",
    theme_id: "theme-auth",
    triage_verdict: {
      id: "tv-lin-19",
      ticket_id: "tkt-lin-19",
      run_id: "boop-triage-acme-boop-1111111111",
      outcome: "triaged",
      reproducible: true,
      is_bug: true,
      is_actionable: true,
      reason: "Confirmed missing state comparison in OAuth callback handler.",
      evidence: ["confirmed repo path: apps/receiver/internal/auth/handler.go"],
      next_profile: "planning",
      recorded_at: "2026-12-19T15:00:00Z",
    },
    created_at: "2026-12-19T14:30:00Z",
    updated_at: "2026-12-20T09:15:00Z",
  },
  {
    id: "tkt-auth-1",
    source: "authored",
    external_id: "authored-1",
    state: "new",
    title: "Document retry limits",
    body: "Add retry behavior notes to the tenant runbook.",
    body_digest: "486ea46224d1bb4fb680f34f7c9ad96a8f24ec88be73ea8e5a6c65260e9cb8a7",
    created_at: "2026-12-18T08:00:00Z",
    updated_at: "2026-12-18T08:00:00Z",
  },
];

export const TENANT_TICKET_ADOPTIONS = {
  "tkt-lin-19": [
    {
      id: "adp-19",
      ticket_id: "tkt-lin-19",
      goal_id: "goal-sso",
      theme_id: "theme-auth",
      adopted_by: "user:4242",
      adopted_at: "2026-12-20T09:15:00Z",
    },
  ],
};

const TENANT_TICKETS_BY_ID = new Map([
  ["acme", TENANT_TICKETS],
  ["other-workspace", []],
]);

/** Return the ticket fixture list owned by one tenant slug. */
export function ticketsForTenant(tenantId) {
  return TENANT_TICKETS_BY_ID.get(tenantId) ?? [];
}

export const TENANT_INITIATIVES = [
  {
    id: "init-platform",
    title: "Acme Platform",
    description: "Core identity and workspace foundation",
    created_at: "2026-12-18T09:00:00Z",
    updated_at: "2026-12-18T09:00:00Z",
  },
  {
    id: "init-auth",
    parent_id: "init-platform",
    title: "Authentication",
    description: "SSO and session hardening",
    created_at: "2026-12-19T10:00:00Z",
    updated_at: "2026-12-19T10:00:00Z",
  },
];

export const TENANT_GOALS = [
  {
    id: "goal-sso",
    initiative_id: "init-auth",
    title: "Support SSO login",
    why: "Enterprise workspaces require SAML sign-in.",
    deadline: "2027-03-01T23:59:59Z",
    state: "active",
    criteria: [
      {
        id: "crit-sso-1",
        dimension: "ticket-completion",
        question: "Does the change deliver what the ticket asked for?",
        threshold: 0.8,
        position: 0,
        created_at: "2026-12-19T11:00:00Z",
        updated_at: "2026-12-19T11:00:00Z",
      },
      {
        id: "crit-sso-2",
        dimension: "code-correctness",
        question: "Is the change correct and safe to merge?",
        threshold: 0.85,
        position: 1,
        created_at: "2026-12-19T11:00:00Z",
        updated_at: "2026-12-19T11:00:00Z",
      },
    ],
    created_at: "2026-12-19T11:00:00Z",
    updated_at: "2026-12-20T09:15:00Z",
  },
  {
    id: "goal-explore",
    title: "Explore caching strategy",
    why: "",
    state: "draft",
    criteria: [],
    created_at: "2026-12-18T12:00:00Z",
    updated_at: "2026-12-18T12:00:00Z",
  },
];

const TENANT_INITIATIVES_BY_ID = new Map([
  ["acme", TENANT_INITIATIVES],
  ["other-workspace", []],
]);

const TENANT_GOALS_BY_ID = new Map([
  ["acme", TENANT_GOALS],
  ["other-workspace", []],
]);

export function initiativesForTenant(tenantId) {
  return TENANT_INITIATIVES_BY_ID.get(tenantId) ?? [];
}

export function goalsForTenant(tenantId) {
  return TENANT_GOALS_BY_ID.get(tenantId) ?? [];
}

const PLAN_SSO_ITEM_1 = {
  id: "plan-item-sso-1",
  plan_id: "plan-sso-1",
  theme_id: "theme-auth",
  ticket_id: "tkt-lin-19",
  title: "Add SSO callback validation",
  branch: "boop/plan-tkt-lin-19-add-sso-callback",
  pr_number: 357,
  pr_url: "https://github.com/qubitquilt/boop/pull/357",
  scope: "Reject callback requests with mismatched state parameters.",
  definition_of_done: "Constant-time state check verified by unit tests.",
  state: "in_flight",
  position: 0,
  created_at: "2026-12-20T09:20:00Z",
  updated_at: "2026-12-20T09:25:00Z",
};

const TENANT_GOAL_PLANS = {
  "acme:goal-sso": {
    id: "plan-sso-1",
    goal_id: "goal-sso",
    run_id: "boop-planning-acme-boop-2222222222",
    status: "in_flight",
    input_ticket_digest: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    input_repo_ref: "main",
    input_repo_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    theme_groups: [
      {
        theme_id: "theme-auth",
        title: "Authentication",
        description: "Sessions and sign-in flows",
        items: [PLAN_SSO_ITEM_1],
      },
    ],
    items: [PLAN_SSO_ITEM_1],
    proposed_themes: [],
    created_at: "2026-12-20T09:20:00Z",
    updated_at: "2026-12-20T09:25:00Z",
  },
};

export function planForGoal(tenantId, goalId) {
  return TENANT_GOAL_PLANS[`${tenantId}:${goalId}`] ?? null;
}

/**
 * Function-valued ticket ledger fixture matching the receiver's filter and
 * keyset cursor pagination parameters (`adopted`, `state`, `source`,
 * `goal_id`, `cursor`, `limit`).
 */
export function tenantTicketsFixture(searchParams, tenantId = "acme") {
  const adopted = searchParams.get("adopted");
  const state = searchParams.get("state");
  const source = searchParams.get("source");
  const goalId = searchParams.get("goal_id");
  const cursor = searchParams.get("cursor");
  const rawLimit = searchParams.get("limit");
  const parsedLimit = rawLimit ? Number(rawLimit) : 50;
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
  const filtered = ticketsForTenant(tenantId).filter((ticket) => {
    if (adopted === "false" && ticket.goal_id) return false;
    if (adopted === "true" && !ticket.goal_id) return false;
    if (state && ticket.state !== state) return false;
    if (source && ticket.source !== source) return false;
    if (goalId && ticket.goal_id !== goalId) return false;
    return true;
  });
  let start = 0;
  if (cursor) {
    const idx = filtered.findIndex((ticket) => ticket.id === cursor);
    if (idx === -1) return { tickets: [] };
    start = idx + 1;
  }
  const page = filtered.slice(start, start + limit);
  const hasMore = start + page.length < filtered.length;
  return hasMore && page.length > 0
    ? { tickets: page, next_cursor: page[page.length - 1].id }
    : { tickets: page };
}

/**
 * The tenant's own audit trail. Function-valued so the page's filters
 * (actor contains, exact action, target contains) narrow the same way
 * the receiver does — a static list would let a broken filter stay
 * green. The secrets screen reads this with action=secret.update.
 */
export function tenantAuditFixture(searchParams) {
  const events = [
    {
      ID: 1,
      Action: "config.budget.update",
      Actor: "user:4242",
      TargetID: "acme",
      OccurredAt: "2026-09-02T09:00:00Z",
      Details: '{"field":"budget","monthly_usd_cap":200}',
    },
    {
      ID: 2,
      Action: "secret.update",
      Actor: "user:4242",
      TargetID: "openrouter",
      OccurredAt: "2026-09-02T10:00:00Z",
      Details: '{"kind":"openrouter","fingerprint":"9f2c1a7b3d4e"}',
    },
    {
      ID: 3,
      Action: "repo.add",
      Actor: "user:5151",
      TargetID: "qubitquilt/boop",
      OccurredAt: "2026-09-01T08:00:00Z",
      Details: '{"owner":"qubitquilt","name":"boop"}',
    },
  ];
  const actor = searchParams.get("actor");
  const action = searchParams.get("action");
  const targetID = searchParams.get("target_id");
  return {
    events: events.filter(
      (e) =>
        (!actor || e.Actor.includes(actor)) &&
        (!action || e.Action === action) &&
        (!targetID || e.TargetID.includes(targetID)),
    ),
    next_cursor: undefined,
  };
}

/**
 * The tenant run row. `status` sits in its wire position so a raw-body
 * fixture comparison stays stable. The receiver's run store uses the
 * RunStatus enum here (succeeded, not "completed"); the UI maps it to
 * the word "Completed".
 */
function tenantRunRow(status, { reason, facet = "review" } = {}) {
  return {
    id: "run-99",
    owner: "qubitquilt",
    repo: "boop",
    pr_number: 357,
    facet,
    commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    review_number: 27,
    status,
    started_at: "2026-09-01T12:00:00Z",
    ended_at: "2026-09-01T12:05:00Z",
    duration_ms: 300000,
    model: "claude-3-opus",
    input_tokens: 4000,
    output_tokens: 2000,
    total_tokens: 6000,
    cost_usd: 0.42,
    step_count: 12,
    // BOOP-375: the stages the tenant console draws. The same
    // component the admin console uses renders them, so the fixture
    // carries the same shape the receiver sends.
    stages: [
      {
        id: 1,
        run_id: "run-99",
        scope: "",
        stage: "handshake",
        status: "passed",
        attempts: 1,
        started_at: "2026-09-01T12:00:00Z",
        ended_at: "2026-09-01T12:00:05Z",
        duration_ms: 5000,
      },
      {
        id: 2,
        run_id: "run-99",
        scope: "",
        stage: "fetch",
        status: "passed",
        attempts: 1,
        started_at: "2026-09-01T12:00:05Z",
        ended_at: "2026-09-01T12:00:20Z",
        duration_ms: 15000,
      },
      {
        id: 3,
        run_id: "run-99",
        scope: "",
        stage: "sniff",
        status: "passed",
        attempts: 1,
        started_at: "2026-09-01T12:00:20Z",
        ended_at: "2026-09-01T12:04:30Z",
        duration_ms: 250000,
      },
      {
        id: 4,
        run_id: "run-99",
        scope: "sniff",
        stage: "narrate",
        status: "passed",
        attempts: 1,
        started_at: "2026-09-01T12:03:00Z",
        ended_at: "2026-09-01T12:04:30Z",
        duration_ms: 90000,
      },
      {
        id: 5,
        run_id: "run-99",
        scope: "",
        stage: "summary",
        status: "passed",
        attempts: 1,
        started_at: "2026-09-01T12:04:30Z",
        ended_at: "2026-09-01T12:04:50Z",
        duration_ms: 20000,
      },
    ],
    ...(reason !== undefined ? { reason } : {}),
  };
}

export const TENANT_RUNS = {
  runs: [tenantRunRow("succeeded", { reason: null })],
  cursor: null,
};

export const RUN_99 = tenantRunRow("succeeded", { reason: null });

// BOOP-556 (#1066): the acceptance results of run-99's latest verdict.
// Rendered by the Summary tab's shared AcceptanceStrip on run open.
export const RUN_99_ACCEPTANCE_RESULTS = {
  results: [
    {
      run_id: "run-99",
      attempt: 1,
      dimension: "ticket-completion",
      question: "Does the change deliver what the ticket asked for?",
      threshold: 0.8,
      answer: "The change delivers what the ticket asked for.",
      confidence: 0.91,
      met: true,
      evidence: ["The change delivers what the ticket asked for."],
      source: "jev",
      recorded_at: "2026-09-01T12:02:00Z",
    },
    {
      run_id: "run-99",
      attempt: 1,
      dimension: "code-correctness",
      question: "Is the change correct and safe to merge?",
      threshold: 0.8,
      answer: "Two findings block the change.",
      confidence: 0.62,
      met: false,
      evidence: ["Two findings block the change."],
      source: "jev",
      recorded_at: "2026-09-01T12:02:00Z",
    },
  ],
};

export const RUN_99_FINDINGS = {
  run_id: "run-99",
  findings: [
    {
      pk: 1,
      id: "f-1",
      run_id: "run-99",
      lens: "clarity-patterns",
      severity: "info",
      path: "src/example.ts",
      line: 9,
      headline: "Vague phrasing",
      rationale: "Reword for clarity.",
      posted: false,
      recorded_at: "2026-09-01T12:01:00Z",
    },
  ],
};

export const RUN_99_TELEMETRY = {
  run_id: "run-99",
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
  step_count: 12,
  duration_ms: 300000,
  lenses: [],
};

export const RUN_99_ARTIFACTS = {
  run_id: "run-99",
  // BOOP-164: one uploaded artifact so the artifacts tab renders a row
  // and its download path can be exercised.
  artifacts: [
    {
      id: 11,
      run_id: "run-99",
      kind: "diff",
      s3_key: "run-99/diff.patch",
      size_bytes: 2048,
      sha256: "abc123def4567890",
      uploaded: true,
      created_at: "2026-09-01T12:01:00Z",
      // BOOP-375: the stage that produced it. The diff belongs to
      // the fetch stage; an artifact with no stage belongs to the
      // run as a whole.
      stage: "fetch",
    },
    // BOOP-413: the scoped sub-stage's own artifact. The timeline keys
    // a stage row by (scope, stage), so the artifact carries both
    // halves: the narrate sub-stage's artifact is stage narrate under
    // scope sniff, and the macro sniff row must not claim it.
    {
      id: 12,
      run_id: "run-99",
      kind: "response",
      s3_key: "run-99/response/narrate-1.json",
      size_bytes: 4096,
      sha256: "def456abc7890123",
      uploaded: true,
      created_at: "2026-09-01T12:03:30Z",
      stage: "narrate",
      scope: "sniff",
    },
  ],
};

export const RUN_99_FEEDBACK = { run_id: "run-99", feedback: [] };

/**
 * The PR feed. Function-valued so the page's repo / status / mine /
 * triggered-by filters narrow the same way the receiver narrows a real
 * query — a static list would let a filter that never reaches the
 * receiver pass.
 */
export function tenantPrsFixture(searchParams) {
  const prs = [
    {
      owner: "qubitquilt",
      repo: "boop",
      pr_number: 357,
      head_sha: "27a1e98",
      author_login: "michaelruelas",
      author_user_id: 4242,
      title: "Add the PR entity wave",
      state: "open",
      last_seen_at: "2026-10-11T12:00:00Z",
      last_review_run_id: "run-99",
      review_status: "reviewed",
      triggered_by_user_id: 4242,
      triggered_by_login: "michaelruelas",
    },
  ];
  const repo = searchParams.get("repo");
  const status = searchParams.get("status");
  const mine = searchParams.get("mine");
  const triggeredBy = searchParams.get("triggered_by");
  return {
    prs: prs.filter(
      (pr) =>
        (!repo || `${pr.owner}/${pr.repo}` === repo) &&
        (!status || pr.review_status === status) &&
        (mine !== "true" || pr.author_user_id === 4242) &&
        (triggeredBy !== "true" || pr.triggered_by_user_id === 4242),
    ),
    cursor: null,
  };
}

/**
 * BOOP-129: the one-fetch PR detail aggregate. The PR is
 * qubitquilt/boop#357 — the path segments are the PR's owner/repo,
 * not the tenant slug.
 */
export const TENANT_PR_357 = {
  pr: {
    owner: "qubitquilt",
    repo: "boop",
    pr_number: 357,
    head_sha: "27a1e98ecbdef56",
    author_login: "michaelruelas",
    author_user_id: 4242,
    title: "Add the PR entity wave",
    state: "open",
    last_seen_at: "2026-10-11T12:00:00Z",
    last_review_run_id: "run-99",
    review_status: "reviewed",
    triggered_by_user_id: 4242,
    triggered_by_login: "michaelruelas",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    additions: 120,
    deletions: 40,
    changed_files: 6,
    commits: 3,
    review_comments: 2,
    labels: ["wave"],
    requested_reviewers: [],
    author_association: "MEMBER",
  },
  github_fresh: false,
  runs: [tenantRunRow("succeeded")],
  findings_rollup: { by_state: { open: 1, resolved: 1 }, by_severity: { high: 1, info: 1 } },
  telemetry_rollup: {
    run_count: 1,
    success_count: 1,
    cost_usd: 0.42,
    input_tokens: 4000,
    output_tokens: 2000,
    total_tokens: 6000,
    wall_clock_ms: 300000,
    first_started_at: "2026-09-01T12:00:00Z",
    last_ended_at: "2026-09-01T12:05:00Z",
  },
  findings: [
    {
      fingerprint: "fp-open",
      lens: "clarity-patterns",
      severity: "high",
      path: "src/example.ts",
      line: 9,
      headline: "Blocking: the loop skips the last element",
      rationale: "The window ends one short.",
      state: "open",
      first_seen_at: "2026-09-01T12:05:00Z",
      first_seen_run_id: "run-99",
      last_seen_at: "2026-09-01T12:05:00Z",
      last_seen_run_id: "run-99",
      posted_comment_id: 424242,
    },
    {
      fingerprint: "fp-resolved",
      lens: "economy",
      severity: "info",
      path: "src/other.ts",
      line: 3,
      headline: "Wasteful duplicate call",
      rationale: "Cached the last time.",
      state: "resolved",
      first_seen_at: "2026-09-01T12:05:00Z",
      first_seen_run_id: "run-99",
      last_seen_at: "2026-09-01T12:05:00Z",
      last_seen_run_id: "run-99",
      resolved_run_id: "run-99",
    },
  ],
};

/**
 * BOOP-482: the agent fix-prompt routes. The PR scope applies the
 * dialog's state filter and moves its coverage counts with it, so a
 * spec can switch the control and see both the prompt text and the
 * counts change. Severity is unfiltered, so the echo is the full
 * ladder, the way the receiver replies when severity is absent.
 */
export const RUN_99_FIX_PROMPT = {
  run_id: "run-99",
  owner: "qubitquilt",
  repo: "boop",
  pr_number: 357,
  head_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
  include: "actionable",
  findings: [
    {
      pk: 1,
      id: "f-1",
      lens: "clarity-patterns",
      severity: "info",
      path: "src/example.ts",
      line: 9,
      headline: "Vague phrasing",
      rationale: "Reword for clarity.",
      posted: false,
      recorded_at: "2026-09-01T12:01:00Z",
    },
  ],
  counts: { total: 1, included: 1, excluded: 0 },
  prompt: [
    "# Fix findings on qubitquilt/boop#357",
    "",
    "Scope: run run-99",
    "Filter: include=actionable",
    "Coverage: 1 of 1 findings",
    "",
    "## Findings",
    "",
    "### Finding f-1 (pk 1, not posted)",
    "info | clarity-patterns | src/example.ts:9",
    "Vague phrasing",
    "",
    "## Instructions",
    "",
    "For each finding in the Findings list, verify it against the code; fix it if valid, otherwise skip with a reason.",
    "Keep changes focused: do not refactor or reformat unrelated code. Run the tests and linters.",
    "Report every finding in the Findings list as fixed (change) or skipped (reason). A silent skip is a defect.",
    "Run feedback uses pk: `boop feedback post run-99 --finding <pk>`.",
  ].join("\n"),
  generated_at: "2026-10-12T09:00:00Z",
};

export function tenantPrFixPrompt(searchParams) {
  const state = searchParams.get("state") ?? "open";
  const matching = TENANT_PR_357.findings.filter(
    (finding) => state === "all" || finding.state === state,
  );
  const total = TENANT_PR_357.findings.length;
  const included = matching.length;
  const findingBlocks = matching.map(
    (finding) =>
      `### Finding ${finding.fingerprint} (${finding.state})\n` +
      `${finding.severity} | ${finding.lens} | ${finding.path}:${finding.line}\n` +
      `${finding.headline}\n\nRationale: ${finding.rationale}`,
  );
  return {
    owner: "qubitquilt",
    repo: "boop",
    pr_number: 357,
    head_sha: "27a1e98ecbdef56",
    state,
    severity: ["blocking", "follow-up", "optional", "info"],
    findings: matching.map((finding) => ({
      fingerprint: finding.fingerprint,
      lens: finding.lens,
      severity: finding.severity,
      path: finding.path,
      line: finding.line,
      headline: finding.headline,
      rationale: finding.rationale,
      state: finding.state,
      last_seen_run_id: finding.last_seen_run_id,
      last_seen_at: finding.last_seen_at,
    })),
    counts: { total, included, excluded: total - included },
    truncated: false,
    prompt: [
      "# Fix findings on qubitquilt/boop#357",
      "",
      "Scope: PR (all reviews)",
      "Head: 27a1e98ecbdef56",
      `Filter: state=${state}, severity=blocking,follow-up,optional,info`,
      `Coverage: ${included} of ${total} findings${total > included ? ` (${total - included} filtered)` : ""}`,
      "",
      "## Findings",
      "",
      ...findingBlocks,
      "",
      "## Instructions",
      "",
      "For each finding in the Findings list, verify it against the code; fix it if valid, otherwise skip with a reason.",
      "Keep changes focused: do not refactor or reformat unrelated code. Run the tests and linters.",
      "Report every finding in the Findings list as fixed (change) or skipped (reason). A silent skip is a defect.",
      "PR finding IDs are stable across reviews.",
    ].join("\n"),
    generated_at: "2026-10-12T09:00:00Z",
  };
}

/**
 * The tenant reports page fetches one dimension per card:
 * /api/tenants/<id>/reports/<dimension>, each returning a bucketed
 * series (openapi ReportByModel/BySkill/ByUser/ByRepo). A singleton
 * combined /reports route matched no client call and 404'd every card
 * — the console error the page-renders loop was asserting against.
 *
 * An unknown dimension throws at module load: a typo in a route entry
 * must fail the mock at startup, not serve empty cards behind a green
 * console assertion.
 */
export function tenantReportFixture(dimension) {
  const from = "2026-09-01T00:00:00Z";
  const to = "2026-10-01T00:00:00Z";
  const bucketEntry = (extra) => ({
    bucket_start: "2026-09-15T00:00:00Z",
    runs: 12,
    ...extra,
  });
  switch (dimension) {
    case "by-model":
      return {
        dimension,
        bucket: "day",
        from,
        to,
        buckets: [bucketEntry({ model: "claude-3-opus", cost_usd: 4.2 })],
      };
    case "by-skill":
      return {
        dimension,
        bucket: "day",
        from,
        to,
        buckets: [bucketEntry({ skill: "deep", cost_usd: 4.2 })],
      };
    // ReportByUser's buckets carry no cost_usd — the by-user card's cost
    // line reads 0, as it does against the real receiver.
    case "by-user":
      return {
        dimension,
        bucket: "day",
        from,
        to,
        buckets: [bucketEntry({ user_id: 4242, login: "michaelruelas" })],
      };
    case "by-repo":
      return {
        dimension,
        bucket: "day",
        from,
        to,
        buckets: [bucketEntry({ owner: "qubitquilt", repo: "boop", cost_usd: 4.2 })],
      };
    default:
      throw new Error(`mock receiver: unknown report dimension "${dimension}"`);
  }
}
