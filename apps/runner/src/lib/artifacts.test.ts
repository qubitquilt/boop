/**
 * BOOP-19: artifact module tests. The tests run without
 * a network round-trip — a local FetchLike mock mimics
 * the BOOP-18 receiver.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ArtifactState,
  uploadArtifact,
  recordPromptResponse,
  createArtifactsRuntime,
  type ArtifactsRuntime,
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
      body: init?.body ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body)) : undefined,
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
      system: "system instructions",
      model: "test-model",
      temperature: 0.5,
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
  const prompt = JSON.parse(calls[1].body || "{}");
  const response = JSON.parse(calls[4].body || "{}");
  assert.deepEqual(prompt.prompt, { system: "you are" });
  assert.equal(prompt.system, "system instructions");
  assert.ok(!("response" in prompt));
  assert.deepEqual(response.response, { content: "hi" });
  assert.ok(!("prompt" in response));
  assert.ok(!("system" in response));
  assert.deepEqual(response.token_usage, { input: 1, output: 2 });
  assert.equal(response.model, "test-model");
  assert.equal(response.temperature, 0.5);
  assert.equal(response.stage, "walkthrough");
  assert.equal(response.recorded_at, prompt.recorded_at);
  assert.notEqual(JSON.parse(calls[2].body || "{}").sha256, JSON.parse(calls[5].body || "{}").sha256);
});

test("uploadArtifact skips when circuit-breaker open", async () => {
  const { deps, calls } = makeDeps();
  const state = new ArtifactState();
  for (let i = 0; i < 3; i++) state.recordFailure();
  await uploadArtifact(
    {
      kind: "prompt",
      bytes: new TextEncoder().encode("x"),
    },
    {
      jobName: "j",
      dashboardUrl: "http://x",
      dashboardToken: "t",
    },
    deps,
    state,
  );
  assert.equal(calls.length, 0, "skipped while breaker is open");
});

// --- BOOP-19-e: the per-Job runtime wiring -----------------------------

function mockRuntimeFetch() {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body
        ? typeof init.body === "string"
          ? init.body
          : new TextDecoder().decode(new Uint8Array(init.body))
        : undefined,
    });
    if (url.includes("/presign")) {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ url: `https://rustfs.example/put/${calls.length}`, key: `k${calls.length}` }),
      };
    }
    return { status: 200, text: async () => "" };
  };
  return { calls, deps: { fetchImpl, log: () => {}, errlog: () => {} } };
}

const RT_CTX = { jobName: "boop-j", dashboardUrl: "http://boop-receiver:8080", dashboardToken: "tok" };

test("runtime recordPromptResponse enqueues two artifacts and flush posts the index", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordPromptResponse({
    stage: "walkthrough",
    prompt: "you are",
    response: "hi",
    tokenUsage: { input: 1 },
    model: "claude-x",
    temperature: 0.5,
  });
  assert.equal(rt.indexEntries().length, 2);
  await rt.flush();
  // prompt upload (3 ops) + response upload (3 ops) + the model-call
  // ledger (1) + index batch (3 ops) = 10
  assert.equal(calls.length, 10);
  // The batch rides a kind=telemetry upload: presign, PUT bytes, /index.
  const batchAt = calls.findIndex(
    (c) => c.method === "POST" && c.url.includes("/presign") && JSON.parse(c.body || "{}").kind === "telemetry",
  );
  assert.ok(batchAt >= 0);
  const upload = calls.slice(batchAt, batchAt + 3);
  assert.equal(upload[1].method, "PUT");
  const batch = JSON.parse(upload[1].body || "{}");
  assert.equal(batch.artifacts.length, 2);
  assert.equal(batch.artifacts[0].kind, "prompt");
  assert.ok(batch.artifacts[0].sha256.length === 64);
  assert.equal(batch.artifacts[0].model, undefined);
  assert.equal(upload[2].url.includes("/artifacts/index"), true);
  const posts = calls.filter((c) => c.url.includes("/artifacts/index"));
  const promptPost = JSON.parse(posts.find((c) => JSON.parse(c.body || "{}").kind === "prompt")?.body || "{}");
  const responsePost = JSON.parse(posts.find((c) => JSON.parse(c.body || "{}").kind === "response")?.body || "{}");
  const ledgerPost = JSON.parse(upload[2].body || "{}");
  assert.ok(!("index_entry_count" in promptPost));
  assert.ok(!("index_entry_count" in responsePost));
  assert.equal(ledgerPost.index_entry_count, 2);
  assert.ok(!("summary" in ledgerPost));
  const bodies = calls.filter((c) => c.method === "PUT").map((c) => c.body || "");
  const promptBytes = bodies.find((body) => JSON.parse(body).prompt === "you are");
  const responseBytes = bodies.find((body) => JSON.parse(body).response === "hi");
  assert.ok(promptBytes);
  assert.ok(responseBytes);
  const prompt = JSON.parse(promptBytes);
  const response = JSON.parse(responseBytes);
  assert.ok(!("response" in prompt));
  assert.ok(!("prompt" in response));
  assert.equal(response.stage, "walkthrough");
  assert.equal(response.model, "claude-x");
  assert.equal(response.temperature, 0.5);
  assert.deepEqual(response.token_usage, { input: 1 });
  assert.equal(response.recorded_at, prompt.recorded_at);
  assert.equal(promptPost.sha256, createHash("sha256").update(promptBytes).digest("hex"));
  assert.equal(responsePost.sha256, createHash("sha256").update(responseBytes).digest("hex"));
  assert.notEqual(promptPost.sha256, responsePost.sha256);
});

test("flush uploads an empty ledger with a zero count", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt = createArtifactsRuntime(RT_CTX, deps);
  await rt.flush();
  assert.equal(calls.length, 3);
  assert.deepEqual(JSON.parse(calls[0].body || "{}").kind, "telemetry");
  assert.equal(JSON.parse(calls[0].body || "{}").filename, "artifact-index.json");
  assert.deepEqual(JSON.parse(calls[1].body || "{}").artifacts, []);
  const post = JSON.parse(calls[2].body || "{}");
  assert.equal(post.index_entry_count, 0);
  assert.ok(!("summary" in post));
});

test("runtime recordDiff records truncated diffs with the flag", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordDiff("x".repeat(100), { truncated: true });
  assert.equal(rt.indexEntries().length, 1);
  await rt.flush();
  const envelope = JSON.parse(calls[1].body || "{}");
  assert.equal(envelope.truncated, true);
});

test("runtime recordDiff captures once per run", () => {
  const { deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordDiff("a");
  rt.recordDiff("b"); // second read of the same diff: skipped
  rt.recordDiff("");
  const entries = rt.indexEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "diff");
  assert.equal(entries[0].filename, "diff.json");
});

test("uploadArtifact failure drops the entry from the ledger", async () => {
  const calls: Call[] = [];
  const failing: any = async (url: string, init: any) => {
    calls.push({ url, method: init?.method ?? "GET" });
    if (url.includes("/presign")) {
      return { status: 500, text: async () => "boom" };
    }
    return { status: 400, text: async () => "" };
  };
  const rt: ArtifactsRuntime = createArtifactsRuntime(
    RT_CTX,
    { fetchImpl: failing, log: () => {}, errlog: () => {} },
  );
  rt.recordPromptResponse({ stage: "walkthrough", prompt: "p", response: "r", tokenUsage: {} });
  await rt.flush();
  // The upload failed on presign; the ledger must NOT
  // advertise the artifact.
  assert.equal(rt.indexEntries().length, 0);
});

test("flush counts only uploads that reached the receiver", async () => {
  const calls: Call[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    const body = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
    calls.push({ url, method: init.method, body });
    if (url.includes("/presign")) {
      const kind = JSON.parse(body).kind;
      if (kind === "prompt") return { status: 500, text: async () => "" };
      return { status: 200, text: async () => JSON.stringify({ url: `https://rustfs.example/${kind}`, key: `key/${kind}` }) };
    }
    return { status: 200, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  rt.recordPromptResponse({ stage: "walkthrough", prompt: "p", response: "r", tokenUsage: {} });
  await rt.flush();
  const ledger = calls.find((call) => call.method === "PUT" && call.url.endsWith("/telemetry"));
  assert.ok(ledger);
  const entries = JSON.parse(ledger.body || "{}").artifacts;
  assert.deepEqual(entries.map((entry: { kind: string }) => entry.kind), ["response"]);
  const ledgerPost = calls.map((call) => call.url.includes("/artifacts/index") ? JSON.parse(call.body || "{}") : null)
    .find((body) => body?.kind === "telemetry");
  assert.equal(ledgerPost.index_entry_count, 1);
});

test("prompt/response filenames are unique per call", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordPromptResponse({ stage: "polisher", prompt: "a", response: "b", tokenUsage: {} });
  rt.recordPromptResponse({ stage: "polisher", prompt: "c", response: "d", tokenUsage: {} });
  await rt.flush();
  // Four per-call artifacts + the two model-call ledger posts + the
  // batch upload (which is itself a kind=telemetry artifact) = 17 calls
  // (6 x 3 ops + 2).
  assert.equal(calls.length, 17);
  const presigns = calls.filter((c) => c.method === "POST" && c.url.includes("/presign"));
  const filenames = presigns.map(
    (c) => (JSON.parse(c.body || "{}") as { filename: string }).filename,
  );
  // The 4 prompt/response filenames are distinct (the
  // artifactStamp counter guarantees uniqueness even within
  // one millisecond); artifact-index.json is the batch.
  const stageFilenames = filenames.filter((n) => n !== "artifact-index.json");
  assert.equal(filenames.length, 5);
  assert.equal(stageFilenames.length, 4);
  assert.equal(new Set(stageFilenames).size, 4, "each upload should carry a distinct filename");
});

test("runtime recordToolInvocation truncates oversized streams at 64 KB", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  const big = "x".repeat(70_000);
  rt.recordToolInvocation({ tool: "run_command", args: { command: "npm test" }, exitCode: 1, stdout: big, stderr: "" });
  assert.equal(rt.indexEntries().length, 1);
  await rt.flush();
  // one tool upload (3 ops) + the tool-call ledger (1) + the index
  // batch (3 ops) = 7
  assert.equal(calls.length, 7);
  assert.equal(calls[0].method, "POST"); // presign
  assert.equal(calls[1].method, "PUT");
  const envelope = JSON.parse(calls[1].body || "{}");
  assert.equal(envelope.stdout_truncated, true);
  assert.equal(envelope.exit_code, 1);
  assert.ok(envelope.stdout.length <= 65_536 + "[truncated]".length + 1);
});


test("runtime recordSummary uploads summary.json with the payload inline on the index POST (BOOP-124)", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordSummary({ head_sha: "abc", verdict: "high", lenses: { run: [], failed: [], skipped: [] } });
  assert.equal(rt.indexEntries().length, 1);
  const entry = rt.indexEntries()[0];
  assert.equal(entry.kind, "summary");
  assert.equal(entry.filename, "summary.json");
  await rt.flush();
  // summary upload: presign (0), PUT (1), /index (2) — the
  // /index body carries the parsed payload under `summary`.
  const upload = calls.slice(0, 3);
  assert.equal(upload[0].url.includes("/artifacts/presign"), true);
  assert.equal(JSON.parse(upload[0].body || "{}").kind, "summary");
  const indexBody = JSON.parse(upload[2].body || "{}");
  assert.equal(indexBody.kind, "summary");
  assert.equal((indexBody.summary as Record<string, unknown>).head_sha, "abc");
  assert.equal((indexBody.summary as Record<string, unknown>).verdict, "high");
});

test("runtime recordSummary ignores a non-object payload", () => {
  const { deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordSummary(undefined as unknown as Record<string, unknown>);
  assert.equal(rt.indexEntries().length, 0);
});

// --- BOOP-433: the failure-time expert-failure bundle --------------------

test("runtime recordExpertFailure serializes a raw Error through serializeExpertFailure (BOOP-433)", async () => {
  // The bundle must carry the error fields the runbook's read
  // path documents — a raw {name, err} pair JSON.stringifies a
  // plain Error to {}, so the runtime serializes each entry the
  // same way the artifact writer's expert-failures-detail.json
  // does (review #1 B1).
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  const err = Object.assign(
    new Error("OpenRouter completion failed (402): upstream body"),
    { statusCode: 402 },
  );
  rt.recordExpertFailure([{ name: "naming-clarity", err }]);
  assert.equal(rt.indexEntries().length, 1);
  const entry = rt.indexEntries()[0];
  assert.equal(entry.kind, "expert_failure");
  assert.equal(entry.filename, "expert-failures-detail.json");
  await rt.flush();
  const upload = calls.slice(0, 3);
  assert.equal(JSON.parse(upload[0].body || "{}").kind, "expert_failure");
  const bytes = upload[1].body || "[]";
  const payload = JSON.parse(bytes);
  assert.equal(Array.isArray(payload), true);
  assert.equal(payload.length, 1);
  assert.equal(payload[0].name, "naming-clarity");
  assert.equal(payload[0].error.message, "OpenRouter completion failed (402): upstream body");
  assert.equal(payload[0].error.statusCode, 402);
});

test("runtime recordExpertFailure dedupes repeats and skips empty input (BOOP-433)", async () => {
  // The run()'s failure paths and the SIGTERM handler can both
  // call this; only the first call may enqueue.
  const { deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordExpertFailure([]);
  rt.recordExpertFailure(null);
  rt.recordExpertFailure(undefined);
  assert.equal(rt.indexEntries().length, 0);
  rt.recordExpertFailure([{ name: "a", err: new Error("boom") }]);
  rt.recordExpertFailure([{ name: "a", err: new Error("boom") }]);
  assert.equal(rt.indexEntries().length, 1);
  await rt.flush();
});

test("runtime recordExpertFailure tolerates non-Error throws (BOOP-433)", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordExpertFailure([
    { name: "string-thrower", err: "just a string" },
    { name: "null-thrower", err: null },
  ]);
  await rt.flush();
  const put = calls[1].body || "[]";
  const payload = JSON.parse(put);
  assert.equal(payload[0].error.message, "just a string");
  assert.ok(payload[1].error.name, "serializeExpertFailure must fill error.name");
});

// --- BOOP-372: the stage an artifact belongs to --------------------------

test("an artifact carries the stage that produced it (BOOP-372)", async () => {
  // The receiver links an artifact to its stage, so a stage's
  // artifacts can be read on their own and as part of the run.
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.setStage("narrate", "sniff");
  rt.recordPromptResponse({
    stage: "narrate",
    prompt: "you are",
    response: "hi",
    tokenUsage: { input: 1 },
  });
  await rt.flush();
  const index = calls.find((c) => c.url.includes("/artifacts/index"));
  assert.ok(index, "the artifact must be indexed");
  const body = JSON.parse(index.body || "{}") as Record<string, unknown>;
  assert.equal(body.stage, "narrate");
  assert.equal(body.scope, "sniff");
});

test("an artifact captured outside a stage belongs to the run (BOOP-372)", async () => {
  const { calls, deps } = mockRuntimeFetch();
  const rt: ArtifactsRuntime = createArtifactsRuntime(RT_CTX, deps);
  rt.recordDiff("x".repeat(10));
  await rt.flush();
  const index = calls.find((c) => c.url.includes("/artifacts/index"));
  assert.ok(index, "the diff must be indexed");
  const body = JSON.parse(index.body || "{}") as Record<string, unknown>;
  assert.ok(!("stage" in body), "a run-level artifact links to no stage");
});

// --- #1003: the freeze manifests and the call ledgers --------------------

test("model and tool ledgers record explicit missing bytes on upload failure (#1003)", async () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    const body = typeof init.body === "string"
      ? init.body
      : init.body ? new TextDecoder().decode(new Uint8Array(init.body)) : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url.includes("/presign")) return { status: 500, text: async () => "down" };
    return { status: 204, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  rt.setStage("dispatch", "sniff");
  rt.recordPromptResponse({ stage: "dispatch", prompt: "p", response: "r", tokenUsage: {} });
  rt.recordToolInvocation({ tool: "run_command", args: { command: "go test" }, exitCode: 1, stdout: "out" });
  await rt.flush();

  const model = calls.filter((c) => c.url.endsWith("/model-calls"));
  assert.equal(model.length, 1);
  const modelBody = JSON.parse(model[0]!.body || "{}");
  assert.equal(modelBody.request_missing, true);
  assert.equal(modelBody.response_missing, true);
  assert.equal(modelBody.stage, "dispatch");
  assert.equal(modelBody.scope, "sniff");
  assert.equal(modelBody.request_sha256.length, 64);
  assert.equal(modelBody.response_sha256.length, 64);

  const tool = calls.filter((c) => c.url.endsWith("/tool-calls"));
  assert.equal(tool.length, 1);
  const toolBody = JSON.parse(tool[0]!.body || "{}");
  assert.equal(toolBody.missing_bytes, true);
  assert.equal(toolBody.exit_code, 1);
  assert.equal(toolBody.tool, "run_command");
  assert.equal(toolBody.args_sha256.length, 64);
  assert.equal(toolBody.output_sha256.length, 64);
});

test("recordManifest reads the object back and verifies the digest (#1003)", async () => {
  const bytes = new TextEncoder().encode('{"hello":"world"}');
  const digest = createHash("sha256").update(bytes).digest("hex");
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url.includes("/presign-get")) {
      return { status: 200, text: async () => JSON.stringify({ url: "https://rustfs.example/get/manifest" }) };
    }
    if (url.includes("/presign")) {
      return { status: 200, text: async () => JSON.stringify({ url: "https://rustfs.example/put", key: "acme/repo/job/manifest/input.json" }) };
    }
    if (url === "https://rustfs.example/get/manifest") {
      return { status: 200, text: async () => new TextDecoder().decode(bytes) };
    }
    return { status: 204, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  const result = await rt.recordManifest({ kind: "input", bytes, digest, inputCount: 2 });
  assert.equal(result.verified, true);
  assert.equal(result.missing, false);
  assert.equal(result.key, "acme/repo/job/manifest/input.json");

  const ledger = calls.filter((c) => c.url.endsWith("/manifests"));
  assert.equal(ledger.length, 1);
  const body = JSON.parse(ledger[0]!.body || "{}");
  assert.equal(body.kind, "input");
  assert.equal(body.digest, digest);
  assert.equal(body.verified, true);
  assert.equal(body.missing, false);
  assert.equal(body.input_count, 2);
});

test("recordManifest marks a digest mismatch as missing (#1003)", async () => {
  const bytes = new TextEncoder().encode('{"hello":"world"}');
  const digest = createHash("sha256").update(bytes).digest("hex");
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
    if (url.includes("/presign-get")) {
      return { status: 200, text: async () => JSON.stringify({ url: "https://rustfs.example/get/manifest" }) };
    }
    if (url.includes("/presign")) {
      return { status: 200, text: async () => JSON.stringify({ url: "https://rustfs.example/put", key: "acme/repo/job/manifest/input.json" }) };
    }
    if (url === "https://rustfs.example/get/manifest") {
      return { status: 200, text: async () => '{"hello":"tampered"}' };
    }
    return { status: 204, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  const result = await rt.recordManifest({ kind: "configuration", bytes, digest, inputCount: 3 });
  assert.equal(result.verified, false);
  assert.equal(result.missing, true);
  const body = JSON.parse(calls.filter((c) => c.url.endsWith("/manifests"))[0]!.body || "{}");
  assert.equal(body.verified, false);
  assert.equal(body.missing, true);
});

test("recordManifest records missing bytes when the upload fails (#1003)", async () => {
  const bytes = new TextEncoder().encode("{}");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
    if (url.includes("/presign")) return { status: 503, text: async () => "" };
    return { status: 204, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  const result = await rt.recordManifest({ kind: "input", bytes, digest, inputCount: 0 });
  assert.equal(result.verified, false);
  assert.equal(result.missing, true);
  const body = JSON.parse(calls.filter((c) => c.url.endsWith("/manifests"))[0]!.body || "{}");
  assert.equal(body.missing, true);
  assert.equal(body.verified, false);
});

test("recordManifest records a build failure without attempting an upload (#1003)", async () => {
  const digest = createHash("sha256").update("missing").digest("hex");
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl: any = async (url: string, init: any) => {
    calls.push({ url, method: init?.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
    return { status: 204, text: async () => "" };
  };
  const rt = createArtifactsRuntime(RT_CTX, { fetchImpl, log: () => {}, errlog: () => {} });
  const result = await rt.recordManifest({
    kind: "configuration", bytes: new Uint8Array(), digest, inputCount: 0, missing: true,
  });
  assert.equal(result.verified, false);
  assert.equal(result.missing, true);
  assert.equal(calls.filter((c) => c.url.includes("/presign")).length, 0);
  const body = JSON.parse(calls.filter((c) => c.url.endsWith("/manifests"))[0]!.body || "{}");
  assert.equal(body.missing, true);
  assert.equal(body.digest, digest);
});
