/**
 * System-surface fixtures: the live run, its log bytes, and the
 * platform health block the admin System page renders.
 *
 * Shapes mirror apps/api/openapi.yaml through
 * packages/api-client/src/types.gen.ts. A receiver change updates these;
 * an assertion is never loosened to match a stale fixture.
 */

/**
 * The live run's detail row: running before its stream ends,
 * succeeded after (heartbeat far in the past, which is the
 * stale-heartbeat badge fixture).
 */
export function liveRunDetail(status, id = "run-live-1") {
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

/**
 * BOOP-141: the Now row, the two performance windows, a failure-class
 * split, one fleet row, and two stuck runs.
 */
export function systemHealthFixture() {
  const stuck = (id, pr) => ({
    id,
    owner: "qubitquilt",
    repo: "boop",
    pr_number: pr,
    commit_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
    review_number: 1,
    installation_id: 1,
    tenant_id: "acme",
    status: "running",
    started_at: "2026-09-01T12:00:00Z",
    last_heartbeat_at: "2026-09-01T12:00:30Z",
    created_at: "2026-09-01T12:00:00Z",
    updated_at: "2026-09-01T12:05:00Z",
  });
  return {
    now: {
      pending_runs: 1,
      running_runs: 3,
      oldest_pending_age_seconds: 600,
      runs_last_hour: 14,
      stuck_runs: 2,
      failed_provisioning_tenants: 1,
    },
    performance: {
      window_7d: {
        completed_runs: 12,
        succeeded_runs: 9,
        success_rate: 0.75,
        duration_p50_ms: 6500,
        duration_p95_ms: 11450,
      },
      window_30d: {
        completed_runs: 12,
        succeeded_runs: 9,
        success_rate: 0.75,
        duration_p50_ms: 6500,
        duration_p95_ms: 11450,
      },
      failure_classes: [{ failure_class: "json_parse_fail", count: 3 }],
    },
    analysis_conditions: {
      sampled_runs: 4,
      codegraph_initialized_rate: 0.75,
      median_codegraph_index_ms: 4600,
      median_repo_size_bytes: 12582912,
    },
    fleet: [{ tenant_id: "acme", runs_24h: 16, failures_24h: 3, stuck: 2 }],
    stuck_runs: [
      stuck("boop-acme-stuck-1-aaaaaaa", 501),
      stuck("boop-acme-stuck-2-bbbbbbb", 502),
    ],
    generated_at: "2026-09-01T12:30:00Z",
    version: "9.9.9-e2e",
    commit: "e2e0000000000000000000000000000000000001",
  };
}

/**
 * The parsed run.jsonl bytes, keyed by run id. The same-origin
 * /api/admin/runs/{id}/logs/raw route is the only reader, so adding a
 * run is a single edit.
 */
export const RAW_LOGS = new Map([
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
 * The raw artifact bytes the file viewer fetches, keyed by
 * `${runId}/${artifactId}`. One reader: the same-origin
 * /api/admin/runs/{id}/artifacts/{artifactId}/raw route. A null value
 * means the artifact is registered but was never stored, so the route
 * 404s. Adding an artifact touches this map and the run-detail fixture
 * above — two edits.
 */
export const RAW_ARTIFACTS = new Map([
  ["run-staged-1/1", "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new\n"],
  ["run-staged-1/2", '{"verdict":"approve","findings":0}\n'],
  // Listed as uploaded in the fixture but never stored: the miss case is
  // an explicit null, not an absent key.
  ["run-staged-1/3", null],
]);
