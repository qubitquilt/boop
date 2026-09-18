/**
 * BOOP-222: artifact module tests. The tests run without
 * a network round-trip — a local FetchLike mock mimics
 * the BOOP-221 receiver.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArtifactState,
  uploadArtifact,
  recordPromptResponse,
  recordToolInvocation,
  artifactCtxFromEnv,
  captureRunnerDiff,
  captureRunnerPromptResponse,
  captureRunnerToolInvocation,
  getRunnerArtifacts,
  resetRunnerArtifacts,
  postRunnerArtifactsIfAny,
} from "./artifacts.ts";

type Call = {
  url: string;
  method: string;
  body?: string;
  token?: string;
};

function makeDeps() {
  const calls: Call[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body:
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : init?.body
              ? "<bytes>"
              : undefined,
      token: init?.headers?.["X-BOOP-Runner-Token"],
    });
    if (url.includes("/presign")) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            url: "https://rustfs.example/put",
            key: "prompts/x.json",
            retention_days: 90,
            expires_at: new Date().toISOString(),
          }),
      };
    }
    if (init?.method === "PUT") {
      return { status: 200, text: async () => "" };
    }
    return { status: 204, text: async () => "" };
  };
  return {
    deps: { fetchImpl, log: () => {}, errlog: () => {} },
    calls,
  };
}

test("ArtifactState.recordFailure escalates breaker at threshold", () => {
  const s = new ArtifactState();
  s.recordFailure();
  assert.equal(s.circuitBreakerOpen(), false);
  s.recordFailure();
  assert.equal(s.circuitBreakerOpen(), false);
  s.recordFailure();
  assert.equal(s.circuitBreakerOpen(), true);
  s.recordSuccess();
  assert.equal(s.circuitBreakerOpen(), false);
});

test("uploadArtifact walks presign → PUT → index", async () => {
  const { deps, calls } = makeDeps();
  const state = new ArtifactState();
  await uploadArtifact(
    {
      kind: "prompt",
      filename: "x.json",
      bytes: new TextEncoder().encode('{"prompt":"hi"}'),
    },
    {
      jobName: "boop-acme-alpha-1-deadbee",
      dashboardUrl: "http://boop-receiver:8080",
      dashboardToken: "secret",
    },
    deps,
    state,
  );
  // Three calls: presign, PUT, index.
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "http://boop-receiver:8080/api/runs/boop-acme-alpha-1-deadbee/artifacts/presign");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].token, "secret");
  assert.equal(calls[1].method, "PUT");
  assert.equal(calls[2].url, "http://boop-receiver:8080/api/runs/boop-acme-alpha-1-deadbee/artifacts/index");
});

test("recordPromptResponse captures both prompt and response", async () => {
  const { deps, calls } = makeDeps();
  const state = new ArtifactState();
  await recordPromptResponse(
    {
      stage: "walkthrough",
      prompt: { system: "you are" },
      response: { content: "hi" },
      tokenUsage: { input: 1, output: 2 },
    },
    {
      jobName: "boop-acme-1",
      dashboardUrl: "http://boop-receiver:8080",
      dashboardToken: "t",
    },
    deps,
    state,
    () => {},
  );
  // 2 calls × 3 ops = 6
  assert.equal(calls.length, 6);
});

// (moved: runner-wiring block appended below)
// --- Runner wiring tests (222b/222c/222d hook side). The
// --- capture helpers resolve ctx/state from the env instead
// --- of a caller-threaded ctx, so each test swaps BOOP_* in,
// --- resets the singleton, and stubs globalThis.fetch; the
// --- finally restores all of it.

const RUNNER_ENV_KEYS = [
  "BOOP_JOB_NAME",
  "BOOP_DASHBOARD_URL",
  "BOOP_DASHBOARD_TOKEN",
];

const FAKE_ENV: Record<string, string> = {
  BOOP_JOB_NAME: "boop-acme-1-deadbee",
  BOOP_DASHBOARD_URL: "http://boop-receiver:8080",
  BOOP_DASHBOARD_TOKEN: "tok",
};

type AnyCall = { url: string; method: string; body?: string; headers: Record<string, unknown> };

async function withRunnerEnv(
  env: Record<string, string> | undefined,
  fn?: (calls: AnyCall[]) => Promise<void> | void,
): Promise<AnyCall[]> {
  const saved: Record<string, string | undefined> = {};
  for (const k of RUNNER_ENV_KEYS) saved[k] = process.env[k];
  if (env === undefined) {
    for (const k of RUNNER_ENV_KEYS) delete process.env[k];
  } else {
    for (const k of RUNNER_ENV_KEYS) process.env[k] = env[k];
  }
  resetRunnerArtifacts();
  const savedFetch = (globalThis as any).fetch;
  const calls: AnyCall[] = [];
  (globalThis as any).fetch = (async (url: string, init: any) => {
    let body: string | undefined;
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof Uint8Array) body = new TextDecoder().decode(init.body);
    else if (init?.body) body = "<bytes>";
    calls.push({
      url,
      method: init?.method ?? "GET",
      body,
      headers: init?.headers,
    });
    if (url.includes("/presign")) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            url: "https://rustfs.example/put",
            key: "k",
            retention_days: 90,
            expires_at: "x",
          }),
      };
    }
    if (init?.method === "PUT") return { status: 200, text: async () => "" };
    return { status: 204, text: async () => "" };
  }) as any;
  try {
    if (fn) {
      await fn(calls);
      // The capture helpers are fire-and-forget; let the
      // upload chain drain before the assertions run.
      for (let i = 0; i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
    return calls;
  } finally {
    (globalThis as any).fetch = savedFetch;
    for (const k of RUNNER_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRunnerArtifacts();
  }
}

test("artifactCtxFromEnv reads the three BOOP_* vars", () => {
  assert.deepEqual(artifactCtxFromEnv(FAKE_ENV), {
    jobName: "boop-acme-1-deadbee",
    dashboardUrl: "http://boop-receiver:8080",
    dashboardToken: "tok",
  });
});

test("getRunnerArtifacts returns null when the env is unconfigured", async () => {
  const calls = await withRunnerEnv(undefined, () => {});
  assert.equal(calls.length, 0);
  assert.equal(getRunnerArtifacts(), null);
});

test("capture helpers no-op without the artifact env", async () => {
  const calls = await withRunnerEnv(undefined, () => {
    captureRunnerPromptResponse({ stage: "s", prompt: {}, response: {}, tokenUsage: {} });
    captureRunnerToolInvocation({ tool: "run_command", args: {}, exitCode: 0, stdout: "", stderr: "" });
    captureRunnerDiff("diff text");
  });
  assert.equal(calls.length, 0);
});

test("captureRunnerPromptResponse uploads the replayable bundle (222b)", async () => {
  const calls = await withRunnerEnv(FAKE_ENV, () => {
    captureRunnerPromptResponse({
      stage: "walkthrough",
      prompt: "the prompt",
      system: "the system",
      response: { text: "the response" },
      tokenUsage: { input: 1, output: 2 },
      model: "anthropic/claude-x",
      temperature: 0.3,
    });
  });
  // prompt + response rows, each presign → PUT → index = 6 calls.
  assert.equal(calls.length, 6);
  const putCall = calls.find((c) => c.method === "PUT");
  assert.ok(putCall, "uploads PUT the bundle");
  const payload = JSON.parse(putCall!.body!);
  assert.equal(payload.stage, "walkthrough");
  assert.equal(payload.model, "anthropic/claude-x");
  assert.equal(payload.temperature, 0.3);
  assert.equal(payload.system, "the system");
  assert.deepEqual(payload.token_usage, { input: 1, output: 2 });
  for (const c of calls) {
    if (c.method === "POST") {
      assert.equal(c.headers["X-BOOP-Runner-Token"], "tok");
    }
  }
});

test("captureRunnerDiff uploads once per run and skips re-reads (222c)", async () => {
  const calls = await withRunnerEnv(FAKE_ENV, () => {
    captureRunnerDiff("diff v1");
    captureRunnerDiff("diff v2");
    captureRunnerDiff("");
  });
  assert.equal(calls.length, 3, "one bundle: presign + PUT + index");
  const putCall = calls.find((c) => c.method === "PUT");
  assert.ok(putCall?.body!.includes("diff v1"), "first read wins");
  assert.ok(!putCall?.body!.includes("diff v2"), "re-reads are skipped");
});

test("captureRunnerToolInvocation records the tool call (222d)", async () => {
  const calls = await withRunnerEnv(FAKE_ENV, () => {
    captureRunnerToolInvocation({
      tool: "run_command",
      args: { command: "npm test" },
      exitCode: 124,
      stdout: "ok".repeat(100),
      stderr: "timeout",
    });
  });
  assert.equal(calls.length, 3);
  const putCall = calls.find((c) => c.method === "PUT");
  assert.ok(putCall);
  const payload = JSON.parse(putCall!.body!);
  assert.equal(payload.tool, "run_command");
  assert.equal(payload.exit_code, 124);
  assert.equal(payload.args.command, "npm test");
});

// BOOP-222e: the end-of-run flush. postRunnerArtifactsIfAny
// serializes the per-run ledger as one kind:"index" bundle
// (presign → PUT → index), clears the ledger only on success,
// no-ops on an empty ledger or an open breaker, and retains
// the ledger on failure so a retry carries the payload.
test("postRunnerArtifactsIfAny flushes the ledger and clears on success", async () => {
  const { deps, calls } = makeDeps();
  const state = new ArtifactState();
  const ledger = [
    { kind: "diff" as const, filename: "diff.json", size_bytes: 6, sha256: "aa" },
    {
      kind: "tool_invocation" as const,
      filename: "run_command.json",
      size_bytes: 10,
      sha256: "bb",
    },
  ];
  await postRunnerArtifactsIfAny(
    { jobName: "boop-acme-1", dashboardUrl: "http://boop-receiver:8080", dashboardToken: "t" },
    deps,
    state,
    ledger,
  );
  const putCall = calls.find((c) => c.method === "PUT");
  assert.ok(putCall);
  const bundle = JSON.parse(putCall!.body!);
  assert.equal(bundle.job_name, "boop-acme-1");
  // The bundle serializes the pre-flush ledger; the flush's
  // own "index" entry is appended to the ledger during the
  // upload (and is gone again once the success-clear runs).
  assert.equal(bundle.artifact_count, 2, "the pre-flush ledger");
  assert.equal(bundle.artifact_count, bundle.artifacts.length, "count matches the serialized list");
  assert.deepEqual(
    bundle.artifacts.slice(0, 2),
    [
      { kind: "diff", filename: "diff.json", size_bytes: 6, sha256: "aa" },
      { kind: "tool_invocation", filename: "run_command.json", size_bytes: 10, sha256: "bb" },
    ],
  );
  assert.equal(ledger.length, 0, "ledger cleared after a successful flush");
});

test("postRunnerArtifactsIfAny no-ops on an empty ledger or an open breaker", async () => {
  const { deps, calls } = makeDeps();
  const state = new ArtifactState();
  const ctx = { jobName: "j", dashboardUrl: "http://x", dashboardToken: "t" };
  await postRunnerArtifactsIfAny(ctx, deps, state, []);
  await postRunnerArtifactsIfAny(ctx, deps, state);
  for (let i = 0; i < 3; i++) state.recordFailure();
  await postRunnerArtifactsIfAny(ctx, deps, state, [
    { kind: "diff", filename: "diff.json", size_bytes: 1, sha256: "x" },
  ]);
  assert.equal(calls.length, 0);
});

test("postRunnerArtifactsIfAny retains the ledger when the flush fails", async () => {
  const calls: Call[] = [];
  const fetchImpl: any = async () => {
    calls.push({ url: "fail", method: "POST" });
    throw new Error("down");
  };
  const state = new ArtifactState();
  const ledger = [
    { kind: "diff" as const, filename: "diff.json", size_bytes: 1, sha256: "x" },
  ];
  await postRunnerArtifactsIfAny(
    { jobName: "j", dashboardUrl: "http://x", dashboardToken: "t" },
    { fetchImpl, log: () => {}, errlog: () => {} },
    state,
    ledger,
  );
  assert.equal(ledger.length, 1, "failed flush retains the payload for retry");
});

// Review F1: the awaited end-of-run flush must include captures that
// were in flight when it ran. captureRunnerToolInvocation is
// fire-and-forget; with a deliberately slow transport, flushing
// without a drain would serialize the ledger before the capture's
// ledger push. drainRunnerArtifacts (called by index.ts before the
// flush) waits for those, so the bundle carries the entry.
test("flush-after-drain includes the slow in-flight capture", async () => {
  const { drainRunnerArtifacts } = await import("./artifacts.ts");
  const savedFetch = (globalThis as any).fetch;
  const seen: { url: string; method: string; body?: string }[] = [];
  const delayedFetch: any = (url: string, init: any) =>
    new Promise((resolve) =>
      setTimeout(() => {
        seen.push({
          url,
          method: init?.method ?? "GET",
          body:
            typeof init?.body === "string"
              ? init.body
              : init?.body instanceof Uint8Array
                ? new TextDecoder().decode(init.body)
                : undefined,
        });
        if (url.includes("/presign")) {
          resolve({
            status: 200,
            text: async () =>
              JSON.stringify({ url: "https://rustfs.example/put", key: "k", retention_days: 90, expires_at: "x" }),
          });
        } else {
          resolve({ status: 204, text: async () => "" });
        }
      }, 30),
    );
  (globalThis as any).fetch = delayedFetch;
  const saved: Record<string, string | undefined> = {};
  for (const k of RUNNER_ENV_KEYS) saved[k] = process.env[k];
  for (const k of RUNNER_ENV_KEYS) process.env[k] = FAKE_ENV[k];
  resetRunnerArtifacts();
  try {
    captureRunnerToolInvocation({
      tool: "run_command",
      args: { command: "final check" },
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    });
    // Drain with the capture still in flight (the review's F1 race).
    await drainRunnerArtifacts(getRunnerArtifacts()!);
    await postRunnerArtifactsIfAny(
      { jobName: FAKE_ENV.BOOP_JOB_NAME, dashboardUrl: FAKE_ENV.BOOP_DASHBOARD_URL, dashboardToken: FAKE_ENV.BOOP_DASHBOARD_TOKEN },
      { fetchImpl: delayedFetch, log: () => {}, errlog: () => {} },
      getRunnerArtifacts()!.state,
      getRunnerArtifacts()!.ledger,
    );
    const put = seen.find((c) => c.method === "PUT" && c.url === "https://rustfs.example/put" && c.body?.includes("final check"));
    assert.ok(put, "the in-flight run_command upload completed before the bundle");
    const bundlePuts = seen.filter((c) => c.method === "PUT");
    const bundle = bundlePuts
      .map((c) => JSON.parse(c.body ?? "{}"))
      .find((b) => b.artifacts !== undefined);
    assert.ok(bundle, "an index bundle was flushed");
    assert.ok(
      bundle.artifacts.some((a: any) => a.kind === "tool_invocation"),
      "bundle includes the in-flight capture",
    );
  } finally {
    (globalThis as any).fetch = savedFetch;
    for (const k of RUNNER_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetRunnerArtifacts();
  }
});
