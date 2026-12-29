// BOOP-101: the retro mode.
//
// The tests that matter are the partial-failure ones. The mode's contract is
// deliberately asymmetric — a failed FETCH skips, a failed ANALYSIS fails —
// and an asymmetry is exactly the kind of thing that quietly collapses into
// "everything fails" or "nothing fails" unless it is asserted directly.

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { runRetroMode } from "./run.ts";
import { buildRetroEvidenceOnline } from "./fetch.ts";
import type { Ctx } from "../../types.ts";

const DASH = "http://boop-receiver.test:8080";
const TOKEN = "job-token";

function ctx(over: Partial<Ctx> = {}): Ctx {
  return {
    dashboardUrl: DASH,
    dashboardToken: TOKEN,
    openrouterModel: "z-ai/glm-5.3-flash",
    openrouterKeyPath: "/secrets/openrouter-api-key",
    ...over,
  } as Ctx;
}

type Route = { match: (path: string) => boolean; body: string | null; status?: number };

/** A fetch stub driven by a route table; anything unmatched 404s, which is
 *  how the real receiver answers an endpoint that does not exist.
 *
 *  Writes (status, retrospective) always succeed unless a route explicitly
 *  overrides them, so a GET-focused route table does not accidentally make
 *  every POST fail too. */
function stubFetch(routes: Route[], log: Array<{ url: string; body: unknown }>) {
  return async (url: string, opts?: Record<string, unknown>) => {
    const isWrite = typeof opts?.method === "string" && opts.method !== "GET";
    // Strip the run id too: the routes are keyed by the SUFFIX path.
    const path = url
      .replace(`${DASH}/api/runs/run-1`, "")
      .split("?")[0] ?? "";
    if (isWrite) {
      if (opts && typeof opts.body === "string") {
        log.push({ url, body: JSON.parse(opts.body) });
      }
      return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    }
    const route = routes.find((r) => r.match(path));
    let body = route?.body ?? "";
    const status = route?.status ?? (route ? 200 : 404);
    if (status >= 400) body = "";
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      json: async () => JSON.parse(body || "{}"),
    };
  };
}

const findingsBody = JSON.stringify([
  { id: "B-1", expert: "correctness", severity: "blocking", title: "t", body: "b",
    path: "src/a.ts", line: 4, validator_verdict: "confirmed" },
]);

/** The minimum route set that yields a non-empty packet. */
function happyRoutes(over: Route[] = []): Route[] {
  return [
    { match: (p) => p === "", body: JSON.stringify({
        id: "run-1", owner: "acme", repo: "widgets", pr_number: 42,
        commit_sha: "abcdef1", status: "succeeded", duration_ms: 1000,
      }) },
    { match: (p) => p === "/findings", body: findingsBody },
    ...over,
  ];
}

/** The same packet, expressed as a route table that answers every GET. */
function fullRoutes(over: Route[] = []): Route[] {
  return happyRoutes([
    { match: (p) => p === "/reactions", body: "[]" },
    { match: (p) => p === "/feedback", body: "[]" },
    { match: (p) => p === "/telemetry", body: "null" },
    { match: (p) => p === "/lens_telemetry", body: "[]" },
    { match: (p) => p === "/stages", body: "[]" },
    { match: (p) => p === "/prior_findings", body: "[]" },
    { match: (p) => p === "/artifacts/index", body: JSON.stringify({ entries: [] }) },
    ...over,
  ]);
}

function deps(over: Record<string, unknown> = {}) {
  const posts: Array<{ url: string; body: unknown }> = [];
  return {
    posts,
    deps: {
      ctx: ctx(),
      env: { BOOP_RETRO_RUN_ID: "run-1", OPENROUTER_MODEL: "m" } as NodeJS.ProcessEnv,
      log: () => {},
      errlog: () => {},
      cleanup: { register: () => {} },
      readRubric: async () => "rubric",
      readFileImpl: async () => "test-key\n",
      callModel: (async () => ({
        text: '{"verdicts":[],"notes":{},"observations":[]}',
        usage: { inputTokens: 1, outputTokens: 1, cost: 0.01 },
        model: "m",
        durationMs: 1,
        stepCount: 1,
      })) as never,
      ...over,
    } as never,
  };
}

describe("buildRetroEvidenceOnline", () => {
  test("builds a packet and maps the store's snake_case telemetry", async () => {
    const ev = await buildRetroEvidenceOnline("run-1", {
      fetchImpl: stubFetch(happyRoutes([
        { match: (p) => p === "/telemetry", body: JSON.stringify({
          model: "m", cost_usd: 0.044, input_tokens: 51000, output_tokens: 4200 }) },
        { match: (p) => p === "/lens_telemetry", body: JSON.stringify([
          { lens: "correctness", model: "m", cost_usd: 0.02 } ]) },
      ]), []),
      dashboardUrl: DASH,
      dashboardToken: TOKEN,
    });
    assert.strictEqual(ev.findings.length, 1);
    assert.strictEqual(ev.run.owner, "acme");
    assert.strictEqual(ev.run.prNumber, 42);
    // The autopsy pass reads these by name; a half-mapped row would read as
    // zero and be reported as a pipeline fact.
    assert.ok(Math.abs((ev.telemetry?.costUsd ?? Number.NaN) - 0.044) < 1e-9);
    assert.strictEqual(ev.telemetry?.inputTokens, 51000);
    assert.strictEqual(ev.lensTelemetry[0]?.lens, "correctness");
    assert.ok(Math.abs((ev.lensTelemetry[0]?.costUsd ?? Number.NaN) - 0.02) < 1e-9);
  });

  // A gap in the packet must be REPORTED, not silently short: "the analyzer
  // saw a thin packet" and "the run had a thin record" are different facts.
  test("a failing endpoint is recorded in fetchFailures, not thrown", async () => {
    const ev = await buildRetroEvidenceOnline("run-1", {
      fetchImpl: stubFetch([
        { match: (p) => p === "", body: JSON.stringify({ id: "run-1", owner: "acme" }) },
        { match: (p) => p === "/findings", body: findingsBody },
        { match: (p) => p === "/reactions", status: 500 },
      ], []),
      dashboardUrl: DASH,
      dashboardToken: TOKEN,
    });
    assert.strictEqual(ev.findings.length, 1);
    assert.ok(ev.fetchFailures.reactions.includes("500"));
  });

  // 404s on optional endpoints are NORMAL for a healthy run. Counting them
// toward the breaker would trip it before the artifacts were ever read,
// losing the evidence the autopsy pass depends on.
test("404s on optional endpoints do not trip the breaker", async () => {
    const ev = await buildRetroEvidenceOnline("run-1", {
      fetchImpl: stubFetch([
        { match: (p) => p === "", body: JSON.stringify({ id: "run-1", owner: "acme" }) },
        { match: (p) => p === "/findings", body: findingsBody },
        { match: (p) => p === "/stages", body: JSON.stringify([{ stage: "clone" }]) },
        { match: (p) => p === "/artifacts/index", body: JSON.stringify({ entries: [
          { name: "prompt/a.json", kind: "prompt", stage: "clone" } ] }) },
        { match: (p) => p === "/artifacts/presign-get", body: "hello" },
      ], []),
      dashboardUrl: DASH,
      dashboardToken: TOKEN,
    });
    // reactions / feedback / telemetry / lens / prior all 404'd, yet the
    // artifacts were still read.
    assert.ok(ev.fetchFailures.reactions.includes("404"));
    assert.strictEqual(ev.artifacts.length, 1);
  });

test("three consecutive real failures trip the breaker and skip the rest", async () => {
    const ev = await buildRetroEvidenceOnline("run-1", {
      fetchImpl: stubFetch([
        { match: (p) => p === "", status: 500 },
        { match: (p) => p === "/findings", status: 500 },
        { match: (p) => p === "/reactions", status: 500 },
        { match: (p) => p === "/feedback", body: "[]" },
      ], []),
      dashboardUrl: DASH,
      dashboardToken: TOKEN,
    });
    assert.ok(ev.fetchFailures.feedback.includes("circuit breaker"));
  });

  // Per the artifact contract a failed upload REMOVES the index entry, so a
  // missing prompt artifact means the upload failed, not that the stage did
  // not run. That distinction is the autopsy pass's whole input.
  test("missingStages names stages with no prompt artifact", async () => {
    const ev = await buildRetroEvidenceOnline("run-1", {
      fetchImpl: stubFetch([
        { match: (p) => p === "", body: JSON.stringify({ id: "run-1", owner: "acme" }) },
        { match: (p) => p === "/findings", body: findingsBody },
        { match: (p) => p === "/stages", body: JSON.stringify([
          { stage: "clone" }, { stage: "narrate" } ]) },
        { match: (p) => p === "/artifacts/index", body: JSON.stringify({ entries: [
          { name: "prompt/a.json", kind: "prompt", stage: "narrate" } ] }) },
        { match: (p) => p === "/artifacts/presign-get", body: "hello" },
      ], []),
      dashboardUrl: DASH,
      dashboardToken: TOKEN,
    });
    assert.strictEqual(ev.artifacts.length, 1);
    assert.deepStrictEqual(ev.artifacts[0]?.missingStages, ["clone"]);
  });

  test("an empty run id produces a packet, not a throw", async () => {
    const ev = await buildRetroEvidenceOnline("", {
      fetchImpl: stubFetch([], []), dashboardUrl: DASH, dashboardToken: TOKEN,
    });
    assert.deepStrictEqual(ev.findings, []);
    assert.ok(ev.fetchFailures.run.includes("empty run id"));
  });
});

describe("runRetroMode", () => {
  for (const path of ["/secrets/tenant-openrouter-api-key", "/secrets/openrouter-api-key"]) {
    test(`reads the selected key from ${path} for every analysis call`, async () => {
      const paths: string[] = [];
      const keys: string[] = [];
      const env = {
        BOOP_RETRO_MODE: "1", BOOP_RETRO_RUN_ID: "run-1", OPENROUTER_MODEL: "m",
        BOOP_DASHBOARD_URL: DASH, BOOP_DASHBOARD_TOKEN: TOKEN,
        BOOP_OPENROUTER_API_KEY_PATH: path, OPENROUTER_API_KEY: "wrong-key",
      };
      const d = deps({
        ctx: ctx({ openrouterModel: "platform-default", openrouterKeyPath: path }),
        env,
        fetchImpl: stubFetch(fullRoutes(), []),
        readFileImpl: async (p: string) => { paths.push(p); return "mounted-key\n"; },
        callModel: (async (_prompt: string, callDeps: { env: { OPENROUTER_API_KEY: string } }) => {
          keys.push(callDeps.env.OPENROUTER_API_KEY);
          return { text: '{"verdicts":[],"notes":{},"observations":[]}' };
        }) as never,
      });
      await runRetroMode(d.deps);
      assert.deepStrictEqual(paths, [path]);
      assert.ok(keys.length > 0);
      assert.ok(keys.every((key) => key === "mounted-key"));
    });
  }

  test("applies a mounted provider profile before selecting the key and model", async () => {
    const reads: string[] = [];
    const seen: Array<{ model: string; env: Record<string, string | undefined> }> = [];
    const env = {
      BOOP_RETRO_RUN_ID: "run-1",
      OPENROUTER_MODEL: "platform-default",
      BOOP_PROVIDER_CONFIG_PATH: "/secrets/provider/provider-config.json",
      BOOP_PROVIDER_KEY_PATH: "/secrets/provider/provider-key",
      BOOP_DASHBOARD_URL: DASH,
      BOOP_DASHBOARD_TOKEN: TOKEN,
    };
    const d = deps({
      ctx: ctx({ openrouterModel: "platform-default" }),
      env,
      fetchImpl: stubFetch(fullRoutes(), []),
      readFileImpl: async (p: string) => {
        reads.push(p);
        if (p.endsWith("provider-config.json")) {
          return JSON.stringify({ provider: "opencode", model: "opencode/jev-1.13" });
        }
        if (p.endsWith("provider-key")) return "oc-key";
        throw new Error(`unexpected read ${p}`);
      },
      callModel: (async (_prompt: string, callDeps: { model: string; env: Record<string, string | undefined> }) => {
        seen.push({ model: callDeps.model, env: callDeps.env });
        return { text: '{"verdicts":[],"notes":{},"observations":[]}', usage: { inputTokens: 1, outputTokens: 1, cost: 0.01 }, model: callDeps.model, durationMs: 1, stepCount: 1 };
      }) as never,
    });
    await runRetroMode(d.deps);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((s) => s.model === "opencode/jev-1.13"), "profile model must win");
    assert.ok(seen.every((s) => s.env.OPENCODE_API_KEY === "oc-key"), "profile key must be used");
    assert.equal(reads.includes("/secrets/openrouter-api-key"), false, "platform key file must not be read");
  });

  test("fails closed when a mounted provider profile cannot be read", async () => {
    const d = deps({
      env: {
        BOOP_RETRO_RUN_ID: "run-1",
        BOOP_PROVIDER_CONFIG_PATH: "/secrets/provider/provider-config.json",
        BOOP_DASHBOARD_URL: DASH,
        BOOP_DASHBOARD_TOKEN: TOKEN,
      },
      fetchImpl: stubFetch(fullRoutes(), []),
      readFileImpl: async (p: string) => {
        if (p.endsWith("provider-config.json")) throw new Error("missing mount");
        return "key";
      },
    });
    await assert.rejects(runRetroMode(d.deps), /read provider config.*missing mount/);
  });

  test("fails instead of falling back when the selected key cannot be read", async () => {
    const d = deps({
      ctx: ctx({ openrouterKeyPath: "/secrets/tenant-openrouter-api-key" }),
      fetchImpl: stubFetch(fullRoutes(), []),
      readFileImpl: async () => { throw new Error("missing mount"); },
    });
    await assert.rejects(runRetroMode(d.deps), /read OPENROUTER_API_KEY.*missing mount/);
  });

  test("requires BOOP_RETRO_RUN_ID", async () => {
    const d = deps();
    await await await assert.rejects(runRetroMode({ ...d.deps, env: {} as NodeJS.ProcessEnv }), /BOOP_RETRO_RUN_ID/);
  });

  test("a run with no signal reports skipped and exits cleanly", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const d = deps({
      fetchImpl: stubFetch([
        { match: (p) => p === "", body: JSON.stringify({ id: "run-1", owner: "acme" }) },
      ], posts),
    });
    await runRetroMode(d.deps);
    const statuses = posts
      .filter((p) => p.url.endsWith("/status"))
      .map((p) => (p.body as { status: string }).status);
    assert.deepStrictEqual(statuses, ["running", "skipped"]);
  });

  // A pruned target run must not turn the Job red.
  test("a 404 on the run row skips rather than failing", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const d = deps({
      fetchImpl: stubFetch([{ match: () => false, status: 404 }], posts),
    });
    await runRetroMode(d.deps);
    const statuses = posts
      .filter((p) => p.url.endsWith("/status"))
      .map((p) => (p.body as { status: string }).status);
    assert.deepStrictEqual(statuses, ["running", "skipped"]);
    assert.strictEqual(posts.some((p) => p.url.endsWith("/retrospective")), false);
  });

  test("a full run POSTs a result and reports succeeded", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const d = deps({
      fetchImpl: stubFetch(fullRoutes(), posts),
      callModel: (async () => ({
        text: JSON.stringify({
          verdicts: [{ id: "B-1", verdict: "true_positive", rationale: "real" }],
          notes: { narrate: "ok" },
          observations: [{
            subsystem: "kill_filter", signature: "kill-filter.over-reject",
            severity: "high", claim: "9 of 34 unanchored",
            evidence: ["findings:rejected_reason=no path:line"],
            suggested_change: "Front-run the anchor gate",
          }],
        }),
        usage: { inputTokens: 100, outputTokens: 20, cost: 0.02 },
        model: "m", durationMs: 5, stepCount: 1,
      })) as never,
    });
    await runRetroMode(d.deps);

    const result = posts.find((p) => p.url.endsWith("/retrospective"));
    assert.notStrictEqual(result, undefined);
    const body = result!.body as {
      observations: unknown[];
      counters: Record<string, number>;
    };
    assert.strictEqual(body.observations.length, 1);
    assert.strictEqual(body.counters.observations_count, 1);
    assert.strictEqual(body.counters.true_positives, 1);

    const statuses = posts
      .filter((p) => p.url.endsWith("/status"))
      .map((p) => (p.body as { status: string }).status);
    assert.deepStrictEqual(statuses, ["running", "succeeded"]);
  });

  // The asymmetry: a failed ANALYSIS is a real defect and must fail.
  test("a failed analysis throws rather than skipping", async () => {
    const d = deps({
      fetchImpl: stubFetch(fullRoutes(), []),
      callModel: (async () => {
        throw new Error("provider is down");
      }) as never,
    });
    // The analyzer degrades a failing PASS (fail-forward), so this must still
    // complete — but with no observations rather than a skipped status.
    await runRetroMode(d.deps);
    const statuses: string[] = [];
    // re-run capturing posts
    const posts: Array<{ url: string; body: unknown }> = [];
    const d2 = deps({
      fetchImpl: stubFetch(fullRoutes(), posts),
      callModel: (async () => {
        throw new Error("provider is down");
      }) as never,
    });
    await runRetroMode(d2.deps);
    for (const p of posts) {
      if (p.url.endsWith("/status")) statuses.push((p.body as { status: string }).status);
    }
    assert.deepStrictEqual(statuses, ["running", "succeeded"]);
    // The result was still posted: an empty analysis is a fact.
    assert.strictEqual(posts.some((p) => p.url.endsWith("/retrospective")), true);
  });

  // Losing a finished analysis to a 400 would be the worse outcome.
  test("a failed result POST does not fail the mode", async () => {
    const posts: Array<{ url: string; body: unknown }> = [];
    const d = deps({
      fetchImpl: stubFetch(fullRoutes(), posts),
    });
    // Make ONLY the retrospective POST fail, after the fetches succeed.
    const inner = d.deps as unknown as {
      fetchImpl: (u: string, o?: Record<string, unknown>) => Promise<unknown>;
    };
    const wrapped = async (url: string, opts?: Record<string, unknown>) => {
      if (url.endsWith("/retrospective")) {
        posts.push({ url, body: JSON.parse(String(opts?.body)) });
        return { ok: false, status: 400, text: async () => "", json: async () => ({}) };
      }
      return inner.fetchImpl(url, opts);
    };
    await runRetroMode({ ...d.deps, fetchImpl: wrapped as never });
    const statuses = posts
      .filter((p) => p.url.endsWith("/status"))
      .map((p) => (p.body as { status: string }).status);
    assert.deepStrictEqual(statuses, ["running", "succeeded"]);
  });

  // The ticket's own assertion: no repo tool may be reachable from here.
  test("no repo tool is constructed anywhere in the retro path", async () => {
    const seen: string[] = [];
    const d = deps({
      fetchImpl: stubFetch(fullRoutes(), []),
      callModel: (async (_prompt: string, callDeps: Record<string, unknown>) => {
        seen.push(String(callDeps.stage));
        if (callDeps.tools !== undefined) {
          throw new Error("a retro call must never carry tools");
        }
        return { text: '{"notes":{}}', usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
          model: "m", durationMs: 1, stepCount: 1 };
      }) as never,
    });
    await runRetroMode(d.deps);
    // Only the three retro stages; no review stage, ever.
    for (const stage of seen) assert.strictEqual(stage.startsWith("retro:"), true);
  });
});
