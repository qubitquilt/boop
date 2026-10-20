// BOOP-370: the runner's half of the durable workflow stage state.
//
// The bar:
//   - the read returns the passed stages and the sub-stages, so a pod
//     that starts after another pod can resume without repeating work;
//   - the read returns null when the store cannot be reached, so the
//     caller falls back to the status comment — and an empty state
//     when the store answers with no rows, so the caller does NOT
//     fall back;
//   - the write posts the whole state, because a pod death must not
//     lose a stage that already passed;
//   - a failed write is reported, never thrown: the review must not
//     fail because a state write did not land.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fetchDurableStageState,
  persistDurableStageState,
  stageKey,
} from "./workflow_state.ts";
import type { Ctx, Deps } from "../types.ts";

const ctx = {
  dashboardUrl: "http://receiver:8080",
  dashboardToken: "runner-token",
  jobName: "boop-acme-boop-7-abc1234",
  prOwner: "qubitquilt",
  prRepo: "boop",
  prNumber: 42,
  prHeadSha: "0123456789abcdef0123456789abcdef01234567",
} as unknown as Ctx;

type Call = { url: string; method: string; body?: string; headers?: Record<string, string> };

function depsWith(
  respond: (call: Call) => { status: number; body?: string },
  calls: Call[] = [],
): { deps: Pick<Deps, "fetchImpl" | "log" | "errlog">; calls: Call[] } {
  const deps = {
    fetchImpl: async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        url: String(url),
        method: String(init.method || "GET"),
        body: typeof init.body === "string" ? init.body : undefined,
        headers: init.headers as Record<string, string> | undefined,
      };
      calls.push(call);
      const res = respond(call);
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        text: async () => res.body ?? "",
        json: async () => JSON.parse(res.body ?? "{}"),
      } as unknown as Response;
    },
    log: () => {},
    errlog: () => {},
  };
  return { deps, calls };
}

test("fetchDurableStageState reads the passed stages and the sub-stages", async () => {
  const body = JSON.stringify({
    run_id: "boop-acme-boop-7-abc1234",
    state: [
      { scope: "", stage: "handshake", status: "passed", attempts: 0 },
      { scope: "", stage: "fetch", status: "passed", attempts: 1 },
      { scope: "sniff", stage: "classify", status: "passed", attempts: 0 },
      { scope: "", stage: "summary", status: "failed", attempts: 0 },
    ],
  });
  const { deps, calls } = depsWith(() => ({ status: 200, body }));

  const state = await fetchDurableStageState(ctx, deps);

  assert.ok(state, "the state must be readable");
  assert.deepEqual(state.passed, ["handshake", "fetch"]);
  assert.deepEqual(state.sub, { sniff: ["classify"] });
  // A failed stage is not a passed stage.
  assert.ok(!state.passed.includes("summary"));
  // The attempt count rides along so a retry budget survives a pod
  // death.
  assert.equal(state.attempts["fetch"], 1);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "GET");
  assert.equal(
    calls[0]?.url,
    "http://receiver:8080/api/runs/boop-acme-boop-7-abc1234/stage-state",
  );
  assert.equal(calls[0]?.headers?.["X-BOOP-Runner-Token"], "runner-token");
});

test("fetchDurableStageState returns an empty state when the store has no rows", async () => {
  const { deps } = depsWith(() => ({
    status: 200,
    body: JSON.stringify({ run_id: "x", state: [] }),
  }));

  const state = await fetchDurableStageState(ctx, deps);

  // An empty state is a real answer. It must not be null, or the
  // caller would fall back to the status comment.
  assert.ok(state, "an empty answer is not a failure");
  assert.deepEqual(state.passed, []);
  assert.deepEqual(state.sub, {});
});

test("fetchDurableStageState returns null when the store cannot be reached", async () => {
  const { deps, calls } = depsWith(() => ({ status: 503 }));

  const state = await fetchDurableStageState(ctx, deps);

  assert.equal(state, null, "an unreachable store must be null so the caller falls back");
  assert.ok(calls.length >= 1);
});

test("fetchDurableStageState returns null when the store answers with a malformed body", async () => {
  const { deps } = depsWith(() => ({ status: 200, body: "not json" }));
  assert.equal(await fetchDurableStageState(ctx, deps), null);
});

test("fetchDurableStageState returns null without a receiver to talk to", async () => {
  const bare = { jobName: "boop-acme-boop-7-abc1234" } as unknown as Ctx;
  const { deps, calls } = depsWith(() => ({ status: 200, body: "{}" }));
  assert.equal(await fetchDurableStageState(bare, deps), null);
  assert.equal(calls.length, 0, "no receiver, no request");
});

test("persistDurableStageState posts the whole state", async () => {
  const { deps, calls } = depsWith(() => ({ status: 204 }));

  const ok = await persistDurableStageState(ctx, deps, {
    passed: ["handshake", "fetch"],
    sub: { sniff: ["classify"] },
    attempts: { fetch: 2 },
  });

  assert.equal(ok, "written");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]?.body || "{}"), {
    passed: ["handshake", "fetch"],
    sub: { sniff: ["classify"] },
    attempts: { fetch: 2 },
  });
});

test("persistDurableStageState omits the attempt map when there is none", async () => {
  const { deps, calls } = depsWith(() => ({ status: 204 }));

  await persistDurableStageState(ctx, deps, { passed: ["handshake"], sub: {} });

  const body = JSON.parse(calls[0]?.body || "{}") as Record<string, unknown>;
  assert.ok(!("attempts" in body), "an empty attempt map must not be sent");
});

test("persistDurableStageState reports a failed write without throwing", async () => {
  const { deps, calls } = depsWith(() => ({ status: 500 }));

  const ok = await persistDurableStageState(ctx, deps, {
    passed: ["handshake"],
    sub: {},
  });

  assert.equal(ok, "failed");
  // The write is retried before it is given up on.
  assert.ok(calls.length > 1, `calls = ${calls.length}, want more than one attempt`);
});

test("persistDurableStageState gives up on a rejected token", async () => {
  const { deps, calls } = depsWith(() => ({ status: 401 }));

  const ok = await persistDurableStageState(ctx, deps, {
    passed: ["handshake"],
    sub: {},
  });

  assert.equal(ok, "failed");
  assert.equal(calls.length, 1, "a rejected token is not worth retrying");
});

test("stageKey addresses a macro stage by its id and a sub-stage by macro/stage", () => {
  assert.equal(stageKey("", "handshake"), "handshake");
  assert.equal(stageKey("sniff", "classify"), "sniff/classify");
});

test("persistDurableStageState reports an unconfigured store as unconfigured", async () => {
  // There is no store to write to. Nothing failed, so the caller
  // must not demote a store that was never there.
  const bare = { jobName: "boop-acme-boop-7-abc1234" } as unknown as Ctx;
  const { deps, calls } = depsWith(() => ({ status: 204 }));

  const outcome = await persistDurableStageState(bare, deps, {
    passed: ["handshake"],
    sub: {},
  });

  assert.equal(outcome, "unconfigured");
  assert.equal(calls.length, 0, "no receiver, no request");
});

test("persistDurableStageState does not count a 202 as a committed write", async () => {
  // The receiver answers 202 when the run row is not persisted yet
  // and the runner should retry. Counting that as a write would tell
  // the runner the store is holding the state when it is not.
  const { deps, calls } = depsWith(() => ({ status: 202 }));

  const ok = await persistDurableStageState(ctx, deps, {
    passed: ["handshake"],
    sub: {},
  });

  assert.equal(ok, "failed", "a 202 is not a committed write");
  assert.ok(calls.length > 1, `calls = ${calls.length}, want the 202 to be retried`);
});

test("the durable write is addressed with the shared run URL", async () => {
  // An unset BOOP_JOB_NAME must not address a different run than the
  // read does: runUrl falls back to the derived id.
  const { deps, calls } = depsWith(() => ({ status: 204 }));
  const bare = { ...ctx, jobName: null } as unknown as Ctx;

  await persistDurableStageState(bare, deps, { passed: ["handshake"], sub: {} });

  assert.equal(
    calls[0]?.url,
    "http://receiver:8080/api/runs/qubitquilt-boop-42-0123456/stage-state",
  );
});

test("the durable state is addressed with the shared run URL", async () => {
  // An unset BOOP_JOB_NAME must not address a different run than the
  // other receiver calls: runUrl falls back to the derived id.
  const { deps, calls } = depsWith(() => ({ status: 200, body: JSON.stringify({ state: [] }) }));
  const bare = { ...ctx, jobName: null } as unknown as Ctx;

  await fetchDurableStageState(bare, deps);

  assert.equal(
    calls[0]?.url,
    "http://receiver:8080/api/runs/qubitquilt-boop-42-0123456/stage-state",
  );
});
