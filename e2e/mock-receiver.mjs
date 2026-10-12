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

const ROUTES = new Map([
  ["/api/me/tenants", { tenants: [{ id: "acme", slug: "acme", role: "admin" }] }],
  ["/api/skills", { skills: [] }],

  [`/api/tenants/acme`, tenant],
  [`/api/tenants/acme/config`, { persona: { display_name: "Boop" } }],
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
    // BOOP-380: the one-fetch PR detail aggregate. The PR is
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
  [`/api/tenants/acme/reports`, { by_model: [], by_skill: [], by_user: [], by_repo: [] }],

  [
    "/api/admin/tenants",
    {
      tenants: [
        {
          tenant_id: "acme",
          slug: "acme",
          display_name: "Acme Corp",
          plan: "team",
          status: "active",
          created_at: "2026-01-04T09:12:00Z",
          review_count: 128,
        },
      ],
    },
  ],
  ["/api/admin/metrics/kpis", { runs_today: 12, success_rate: 0.92, cost_today: 3.4, queued_jobs: 0 }],
  ["/api/admin/metrics/series", { series: [] }],
  ["/api/admin/audit", { events: [], cursor: null }],
  ["/api/admin/billing", { tenants: [] }],
  ["/api/admin/settings/flags", { flags: [] }],
  ["/api/admin/settings/admins", { admins: [] }],
  ["/api/admin/settings/secret-rotation", { secrets: [] }],
  ["/api/admin/personas", { personas: [] }],
  // BOOP-354: the retrospective admin surface. The list response carries the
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
  const { pathname } = new URL(req.url ?? "/", "http://localhost");

  // The tenant middleware's live-membership fallback hits this from
  // inside the server, so it has to answer too.
  const body = ROUTES.get(pathname);
  if (body !== undefined) {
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