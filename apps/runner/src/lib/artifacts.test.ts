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
      body: init?.body ? (typeof init.body === "string" ? init.body : "<bytes>") : undefined,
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
