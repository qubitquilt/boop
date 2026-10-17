/**
 * Mock receiver.
 *
 * Both consoles read the Go receiver two ways:
 *
 *   1. browser → `/api/*` same-origin rewrite → receiver
 *   2. server-side render → `BOOP_RECEIVER_URL` + `/api/*`
 *
 * Playwright's page.route() only covers (1). Anything the RSC layer
 * fetches during SSR needs a real listener, so this stands in on
 * :8080 and answers both.
 *
 * Shapes mirror apps/api/openapi.yaml. If a spec starts failing after
 * a receiver change, this fixture is stale — update it, don't loosen
 * the assertion.
 */

import { createServer } from "node:http";

const PORT = Number(process.env.MOCK_RECEIVER_PORT ?? 8080);

// BOOP-139: flip-once flag — the live run's stream having been
// served is what ends the run, so the run-detail fetch that
// follows the stream's end event returns the terminal row.
let liveStreamServed = false;


// The live run's detail rows: running before the stream ends,
// succeeded after (heartbeat far in the past, which is the
// stale-heartbeat badge fixture).
function liveRunDetail(status, id = "run-live-1") {
  return {
    id,
    owner: "qubitquilt",
    repo: "boop",
    pr_number: 400,
    commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    base_ref: "main",
    review_number: 1,
    installation_id: 1,
    tenant_id: "acme",
    status,
    started_at: "2026-09-01T12:00:00Z",
    ended_at: status === "running" ? undefined : "2026-09-01T12:04:00Z",
    duration_ms: status === "running" ? undefined : 240000,
    last_heartbeat_at: "2026-09-01T12:00:30Z",
    created_at: "2026-09-01T12:00:00Z",
    updated_at: "2026-09-01T12:04:00Z",
    stages: [],
    lens_telemetry: [],
    artifacts: [],
  };
}

// The parsed run.jsonl bytes the /logs presign points at. The
// presigned URL is absolute (the real one points at RustFS);
// here it points at this same server, which serves the bytes
// raw below — the browser fetches it cross-origin from the
// app origin, which is why every mock response carries the
// permissive CORS header.

// BOOP-142/BOOP-143: drain a request body to a string.
function chunks(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => resolve(raw));
  });
}

// BOOP-141: the system-health fixture — the Now row, the two
// performance windows (12 completed runs, percentiles served),
// a failure-class split, one fleet row, and two stuck runs.
function systemHealthFixture() {
  const stuck = (id, pr) => ({
    id, owner: "qubitquilt", repo: "boop", pr_number: pr,
    commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3", review_number: 1,
    installation_id: 1, tenant_id: "acme", status: "running",
    started_at: "2026-09-01T12:00:00Z",
    last_heartbeat_at: "2026-09-01T12:00:30Z",
    created_at: "2026-09-01T12:00:00Z", updated_at: "2026-09-01T12:05:00Z",
  });
  return {
    now: {
      pending_runs: 1, running_runs: 3, oldest_pending_age_seconds: 600,
      runs_last_hour: 14, stuck_runs: 2,
    },
    performance: {
      window_7d: { completed_runs: 12, succeeded_runs: 9, success_rate: 0.75, duration_p50_ms: 6500, duration_p95_ms: 11450 },
      window_30d: { completed_runs: 12, succeeded_runs: 9, success_rate: 0.75, duration_p50_ms: 6500, duration_p95_ms: 11450 },
      failure_classes: [{ failure_class: "json_parse_fail", count: 3 }],
    },
    analysis_conditions: { sampled_runs: 4, codegraph_initialized_rate: 0.75, median_codegraph_index_ms: 4600, median_repo_size_bytes: 12582912 },
    fleet: [{ tenant_id: "acme", runs_24h: 16, failures_24h: 3, stuck: 2 }],
    stuck_runs: [stuck("boop-acme-stuck-1-aaaaaaa", 501), stuck("boop-acme-stuck-2-bbbbbbb", 502)],
    generated_at: "2026-09-01T12:30:00Z",
  };
}
// The parsed run.jsonl bytes, keyed by run id. Two readers serve them:
// the same-origin /api/admin/runs/{id}/logs/raw route (what the console
// actually calls) and the legacy /mock-logs/{id}.jsonl presign target.
// One key means adding a run is a single edit.
const RAW_LOGS = new Map([
  [
    "run-staged-1",
    [
      JSON.stringify({ level: "INFO", stage: "auth", msg: "minted installation token" }),
      JSON.stringify({ level: "INFO", stage: "clone", msg: "repo cloned" }),
      JSON.stringify({ level: "ERROR", stage: "review", msg: "expert deep failed" }),
      "panic: goroutine stack overflow (not JSON — render verbatim)",
    ].join("\n") + "\n",
  ],
  [
    "run-live-1",
    [
      JSON.stringify({ level: "INFO", stage: "auth", msg: "artifact log line after end" }),
      JSON.stringify({ level: "INFO", stage: "clone", msg: "repo cloned" }),
    ].join("\n") + "\n",
  ],
]);

/**
 * Shapes are transcribed from packages/api-client/src/types.gen.ts,
 * which is generated from apps/api/openapi.yaml. When a generated
 * type changes, this fixture changes with it — do not paper over it
 * by loosening the page assertions.
 */
const tenant = {
  id: "acme",
  display_name: "Acme Corp",
  plan: "team",
  // Required by the billing page (summary.plan_limits.priority_class).
  plan_limits: {
    priority_class: "boop-medium",
    storage_quota_gb: 20,
    daily_review_limit: 25,
    monthly_review_limit: 500,
  },
  paused: false,
  repo_count: 3,
  created_at: "2026-01-04T09:12:00Z",
};

function adminRunsFixture() {
  return [
    {
      id: "run-staged-1",
      owner: "qubitquilt",
      repo: "boop",
      pr_number: 357,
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
  ]
}

// The tenant reports page fetches one dimension per card:
// /api/tenants/<id>/reports/<dimension>, each returning a bucketed
// series (openapi ReportByModel/BySkill/ByUser/ByRepo). A singleton
// combined /reports route matched no client call and 404'd every card
// — the console error the page-renders loop was asserting against.
//
// An unknown dimension throws at module load: a typo in a route
// entry below must fail the mock at startup, not serve empty cards
// behind a green console assertion.
function tenantReportFixture(dimension) {
  const from = "2026-09-01T00:00:00Z";
  const to = "2026-10-01T00:00:00Z";
  const bucketEntry = (extra) => ({
    bucket_start: "2026-09-15T00:00:00Z",
    runs: 12,
    ...extra,
  });
  switch (dimension) {
    case "by-model":
      return { bucket: "day", from, to, buckets: [bucketEntry({ model: "claude-3-opus", cost_usd: 4.2 })] };
    case "by-skill":
      return { bucket: "day", from, to, buckets: [bucketEntry({ skill: "deep", cost_usd: 4.2 })] };
    // ReportByUser's buckets carry no cost_usd — the by-user card's
    // cost line reads 0, as it does against the real receiver.
    case "by-user":
      return { bucket: "day", from, to, buckets: [bucketEntry({ user_id: 4242, login: "michaelruelas" })] };
    case "by-repo":
      return { bucket: "day", from, to, buckets: [bucketEntry({ owner: "qubitquilt", repo: "boop", cost_usd: 4.2 })] };
    default:
      throw new Error(`mock receiver: unknown report dimension "${dimension}"`);
  }
}

const ROUTES = new Map([
  ["/api/me/tenants", { tenants: [{ id: "acme", slug: "acme", role: "admin" }] }],
  ["/api/skills", { skills: [] }],
  // BOOP-341: the tenant skills screen. `quota` drives the lens
  // ceiling warning; `skills` is empty so the catalog panel renders
  // nothing and the spec's lens row is unambiguous.
  [
    "/api/tenants/acme/skills",
    { skills: [], plan: "solo", quota: 3, eligible_count: 0 },
  ],

  [`/api/tenants/acme`, tenant],
  [
    `/api/tenants/acme/config`,
    {
      persona: { display_name: "Boop" },
      // BOOP-341: one saved lens so the skills page renders a row
      // with its model and temperature inputs. The temperature is
      // fractional on purpose — the e2e spec retypes it keystroke
      // by keystroke to pin the editor's raw-text buffer.
      custom_skills: [{ name: "perf-lens", prompt: "check allocation paths", temperature: 0.25 }],
    },
  ],
  [
    `/api/tenants/acme/kpis`,
    {
      reviews_today: 7,
      daily_review_limit: 25,
      cost_this_month: 41.2,
      monthly_budget_usd: 200,
      success_rate_7d: 0.94,
      active_members: 4,
    },
  ],
  [
    `/api/tenants/acme/runs`,
    {
      runs: [
        {
          id: "run-99",
          owner: "qubitquilt",
          repo: "boop",
          pr_number: 357,
          commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
          review_number: 27,
          status: "completed",
          started_at: "2026-09-01T12:00:00Z",
          ended_at: "2026-09-01T12:05:00Z",
          duration_ms: 300000,
          model: "claude-3-opus",
          input_tokens: 4000,
          output_tokens: 2000,
          total_tokens: 6000,
          cost_usd: 0.42,
          step_count: 12,
          reason: null,
        },
      ],
      cursor: null,
    },
  ],
  [`/api/tenants/acme/runs/run-99`, { id: "run-99", owner: "qubitquilt", repo: "boop", pr_number: 357, commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3", review_number: 27, status: "completed", started_at: "2026-09-01T12:00:00Z", ended_at: "2026-09-01T12:05:00Z", duration_ms: 300000, model: "claude-3-opus", input_tokens: 4000, output_tokens: 2000, total_tokens: 6000, cost_usd: 0.42, step_count: 12, reason: null }],
  [
    `/api/tenants/acme/runs/run-99/findings`,
    {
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
    },
  ],
  [
    `/api/tenants/acme/runs/run-99/telemetry`,
    {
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
    },
  ],
  [`/api/tenants/acme/runs/run-99/artifacts`, { run_id: "run-99", artifacts: [] }],
  [`/api/tenants/acme/runs/run-99/feedback`, { run_id: "run-99", feedback: [] }],
  [
    `/api/tenants/acme/prs`,
    {
      prs: [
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
      ],
      cursor: null,
    },
  ],
  [
    // BOOP-129: the one-fetch PR detail aggregate. The PR is
    // qubitquilt/boop#357 — the path segments are the PR's
    // owner/repo, not the tenant slug.
    `/api/tenants/acme/prs/qubitquilt/boop/357`,
    {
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
      runs: [
        {
          id: "run-99",
          owner: "qubitquilt",
          repo: "boop",
          pr_number: 357,
          commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
          review_number: 27,
          status: "succeeded",
          started_at: "2026-09-01T12:00:00Z",
          ended_at: "2026-09-01T12:05:00Z",
          duration_ms: 300000,
          model: "claude-3-opus",
          input_tokens: 4000,
          output_tokens: 2000,
          total_tokens: 6000,
          cost_usd: 0.42,
          step_count: 12,
        },
      ],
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
    },
  ],
  [`/api/tenants/acme/audit`, { events: [], cursor: null }],
  [`/api/tenants/acme/repos`, { repos: [] }],
  [`/api/tenants/acme/members`, { members: [] }],
  [`/api/tenants/acme/secrets`, { secrets: [] }],
  [`/api/tenants/acme/invoices`, { invoices: [] }],
  [`/api/tenants/acme/reports/by-model`, tenantReportFixture("by-model")],
  [`/api/tenants/acme/reports/by-skill`, tenantReportFixture("by-skill")],
  [`/api/tenants/acme/reports/by-user`, tenantReportFixture("by-user")],
  [`/api/tenants/acme/reports/by-repo`, tenantReportFixture("by-repo")],

  [
    "/api/admin/tenants",
    {
      tenants: [
        {
          // The AdminTenantEntry contract shape (openapi.yaml /
          // types.gen.ts): the receiver's PlatformTenantEntry marshals
          // `id`, not `tenant_id`. A stale tenant_id-shaped fixture
          // here made every RunsFilters option and every TenantsTable
          // row key on undefined — the React key warning the admin
          // console-error tests intermittently catch.
          id: "acme",
          display_name: "Acme Corp",
          plan: "team",
          paused: false,
          repo_count: 128,
          created_at: "2026-01-04T09:12:00Z",
        },
      ],
    },
  ],
  ["/api/admin/metrics/kpis", { runs_today: 12, success_rate: 0.92, cost_today: 3.4, queued_jobs: 0 }],
  // BOOP-141: the home page's four cards read the real KPI block
  // (the /api/admin/metrics route the receiver serves; the
  // kpis alias above predates it and stays for the older path).
  ["/api/admin/metrics", { active_tenants: 4, runs_today: 12, success_rate: 0.92, cost_today: 3.4, mrr: 400, error_budget_pct: 74 }],
  // BOOP-141: the spec shape is {bucket, from, to, points} — the
  // explorer + the metrics page's chart read points.
  ["/api/admin/metrics/series", { bucket: "day", from: "2026-08-02T00:00:00Z", to: "2026-09-01T00:00:00Z", points: [] }],
  ["/api/admin/audit", { events: [], cursor: null }],
  ["/api/admin/billing", { tenants: [] }],
  // BOOP-354: the feature-flag admin page. Two rows for the same
  // key (a tenant-wide row and a repo override) plus an unknown
  // key, so a spec can assert every identity column renders.
  [
    "/api/admin/settings/flags",
    {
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
    },
  ],
  ["/api/admin/settings/admins", { admins: [] }],
  ["/api/admin/settings/secret-rotation", { secrets: [] }],
  ["/api/admin/personas", { personas: [] }],
  // BOOP-103: the retrospective admin surface. The list response carries the
  // two guard fields for real (sampled_runs_by_stratum and
  // population_claim_supported) so the page renders the same way it does
  // against a live receiver — a mock that omitted them would let a page that
  // hides population figures pass Playwright against a shape the API never
  // produces.
  [
    "/api/admin/retrospectives",
    {
      retrospectives: [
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
      ],
      sampled_runs_by_stratum: { baseline: 12, run_failed: 1 },
      population_claim_supported: false,
      window_seed: "2026-10-09T14",
    },
  ],
  [
    // BOOP-133: the global runs surface. One staged run with
    // telemetry + lens rows + artifacts + a legacy run with
    // tenant_id absent — the detail endpoint carries the same
    // staged run with its waterfall sections ([] for the
    // legacy one, never null).
    "/api/admin/runs",
    // Filtered server-side like the real receiver: the page
    // forwards ?status/?tenant/?owner/?repo into the query, so
    // the mock narrows the same way (BOOP-133's status-filter
    // test rides this).
    (query) => {
      let runs = adminRunsFixture();
      const status = query.get("status");
      if (status) runs = runs.filter((r) => r.status === status);
      const tenant = query.get("tenant");
      if (tenant) runs = runs.filter((r) => r.tenant_id === tenant);
      const owner = query.get("owner");
      if (owner) runs = runs.filter((r) => r.owner === owner);
      const repo = query.get("repo");
      if (repo) runs = runs.filter((r) => r.repo === repo);
      return { runs };
    },
  ],


  [
    "/api/admin/runs/run-staged-1",
    {
      id: "run-staged-1",
      owner: "qubitquilt",
      repo: "boop",
      pr_number: 357,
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
      stages: [
        {
          id: 1,
          run_id: "run-staged-1",
          stage: "clone",
          started_at: "2026-09-01T12:00:00Z",
          ended_at: "2026-09-01T12:01:00Z",
          duration_ms: 60000,
          meta: `{"depth":1}`,
        },
        {
          id: 2,
          run_id: "run-staged-1",
          stage: "deep",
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
        },
      ],
    },
  ],
  [
    "/api/admin/runs/run-legacy-1",
    {
      id: "run-legacy-1",
      owner: "higharc",
      repo: "product",
      pr_number: 23929,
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
    },
  ],
  [
    // BOOP-139: the persisted-log presigns. The logs_url is
    // mock-served same-origin so the in-browser byte fetch
    // succeeds without RustFS.
    "/api/admin/runs/run-staged-1/logs",
    {
      run_id: "run-staged-1",
      logs_url: "http://localhost:8080/mock-logs/run-staged-1.jsonl",
      size_bytes: 2048,
      sha256: "abc123def4567890",
      recorded_at: "2026-09-01T12:05:00Z",
    },
  ],
  [
    "/api/admin/runs/run-live-1/logs",
    {
      run_id: "run-live-1",
      logs_url: "http://localhost:8080/mock-logs/run-live-1.jsonl",
      size_bytes: 1024,
      sha256: "beefcafe00000000",
      recorded_at: "2026-09-01T12:05:00Z",
    },
  ],
  [
    "/api/admin/retro-themes",
    {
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
    },
  ],
]);

const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");

  // BOOP-139: the legacy presign target, /mock-logs/{id}.jsonl. The
  // console no longer fetches it (it reads the same-origin /logs/raw
  // route below), but the /logs JSON still advertises it, so it keeps
  // working. The run id is derived so RAW_LOGS stays keyed one way.
  if (pathname.startsWith("/mock-logs/")) {
    // CORS is required: the browser fetches this cross-origin
    // (the app origin is :3001, the mock listens on :8080).
    const id = pathname.slice("/mock-logs/".length).replace(/\.jsonl$/, "");
    res.writeHead(200, {
      "content-type": "text/plain",
      "access-control-allow-origin": "*",
    });
    res.end(RAW_LOGS.get(id) ?? "");
    return;
  }

  // The admin console's same-origin byte reads: the log and one
  // artifact. The console fetches these directly (the presigned URL
  // is cross-origin in production), so the mock serves the bytes on
  // the /api/admin/* paths the app actually calls.
  const rawLog = pathname.match(/^\/api\/admin\/runs\/([^/]+)\/logs\/raw$/);
  if (rawLog) {
    const id = rawLog[1];
    if (id === "run-fallback-1") {
      res.writeHead(409, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ reason: "run_still_running" }));
      return;
    }
    const text = RAW_LOGS.get(id);
    if (text === undefined) {
      res.writeHead(404, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ error: "no logs artifact" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
    res.end(text);
    return;
  }
  const rawArtifact = pathname.match(/^\/api\/admin\/runs\/([^/]+)\/artifacts\/(\d+)\/raw$/);
  if (rawArtifact) {
    if (rawArtifact[1] === "run-staged-1" && rawArtifact[2] === "1") {
      res.writeHead(200, { "content-type": "application/octet-stream", "access-control-allow-origin": "*" });
      res.end("--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new\n");
      return;
    }
    res.writeHead(404, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ error: "artifact not found" }));
    return;
  }

  // BOOP-139: the live run flips to terminal once its stream
  // has been served — the causal order the log viewer depends
  // on (stream `end` -> detail fetch -> artifact). Sticky: a
  // finished run stays finished.
  if (pathname === "/api/admin/runs/run-live-1") {
    const status = liveStreamServed ? "succeeded" : "running";
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(liveRunDetail(status)));
    return;
  }

  // BOOP-139: the SSE stream for the live run — two lines,
  // then the end event that flips the UI to artifact mode.
  if (pathname === "/api/admin/runs/run-live-1/logs/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "access-control-allow-origin": "*",
    });
    res.write(`data: ${JSON.stringify({ level: "INFO", stage: "clone", msg: "stream line one" })}\n\n`);
    res.write(`data: ${JSON.stringify({ level: "ERROR", stage: "review", msg: "stream line two" })}\n\n`);
    liveStreamServed = true;
    res.write(`event: end\ndata: {"status":"succeeded"}\n\n`);
    res.end();
    return;
  }

  // BOOP-139: the fallback run — its stream always fails, so
  // the log viewer falls back to run-detail polling after two
  // EventSource errors.
  if (pathname === "/api/admin/system/health") {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(systemHealthFixture()));
    return;
  }
  if (pathname === "/api/admin/runs/run-fallback-1/logs/stream") {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("stream unavailable");
    return;
  }
  if (pathname === "/api/admin/runs/run-fallback-1") {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(liveRunDetail("running", "run-fallback-1")));
    return;
  }
  if (pathname === "/api/admin/runs/run-fallback-1/logs") {
    res.writeHead(409, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ reason: "run_still_running" }));
    return;
  }

  // BOOP-142 / BOOP-143: the operator controls. The rerun mints
  // a new run id; the cancel records the request (the page's
  // polling shows the transition). Both validate the
  // confirm + reason discipline like the real receiver.
  if (pathname === "/api/admin/runs/run-staged-1/rerun" || pathname === "/api/admin/runs/run-legacy-1/rerun") {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    chunks(req).then((raw) => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* 400 below */ }
      if (body.confirm !== true || !String(body.reason ?? "").trim()) {
        res.writeHead(400, { "content-type": "application/json", "access-control-allow-origin": "*" });
        res.end(JSON.stringify({ field: "confirm", message: "confirm: true required" }));
        return;
      }
      res.writeHead(202, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({
        new_run_id: `${pathname.split("/")[4]}-r1`,
        prior_run_id: pathname.split("/")[4],
        parent_run_id: pathname.split("/")[4],
      }));
    });
    return;
  }
  if (/^\/api\/admin\/runs\/run-(staged-1|legacy-1|fallback-1)\/cancel$/.test(pathname)) {
    chunks(req).then((raw) => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { /* 400 below */ }
      if (body.confirm !== true || !String(body.reason ?? "").trim()) {
        res.writeHead(400, { "content-type": "application/json", "access-control-allow-origin": "*" });
        res.end(JSON.stringify({ field: "confirm", message: "confirm: true required" }));
        return;
      }
      res.writeHead(202, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({
        run_id: pathname.split("/")[4],
        requested_by: "admin:9090",
      }));
    });
    return;
  }

  // BOOP-341: a load-failure switch for the tenant config. The lens
  // editor is only safe to write from loaded state — a PATCH replaces
  // the whole array, so a save issued against the empty default erases
  // every stored lens — and the spec that pins that gate needs a way to
  // make the fetch fail. Header-triggered rather than a sticky flag:
  // Playwright runs two workers, and a global toggle would leak into
  // whatever else was in flight.
  if (
    pathname === "/api/tenants/acme/config" &&
    req.headers["x-boop-fail-config"] === "1"
  ) {
    res.writeHead(500, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    });
    res.end(JSON.stringify({ error: "mock receiver: injected config failure" }));
    return;
  }

  // The tenant middleware's live-membership fallback hits this from
  // inside the server, so it has to answer too. Function-valued
  // routes render from the query string (the /api/admin/runs
  // filters).
  const route = ROUTES.get(pathname);
  if (route !== undefined) {
    const body = typeof route === "function" ? route(searchParams) : route;
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    });
    res.end(JSON.stringify(body));
    return;
  }

  // Unmatched GETs get a clean 404 so the page takes its own
  // "no data" branch rather than a crash. Writes are refused: a
  // spec that needs one should stub it explicitly.
  //
  const status = req.method === "GET" ? 404 : 501;
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
  });
  res.end(JSON.stringify({ error: `mock receiver: no route for ${pathname}` }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock receiver listening on http://127.0.0.1:${PORT}`);
});