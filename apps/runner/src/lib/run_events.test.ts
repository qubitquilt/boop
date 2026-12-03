import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRunEventSink, startEventSpan, type EventContext, type EventSink, type RunEvent } from "./run_events.ts";
import { runStages, runSubWorkflow } from "./workflow.ts";
import { runExperts } from "./experts.ts";
import { callModel } from "./llm/call.ts";
import { closeEngine } from "./llm/host.ts";
import { startUpstream } from "./opencode/loop_upstream_test_helpers.ts";
import type { Deps } from "../types.ts";
import { buildAgentTools } from "./tools.ts";
import { fakeCtx, fakeOctokit, fakeReview, recordingDeps } from "./workflow_test_helpers.ts";

function recorder(): { events: RunEvent[]; context: EventContext } {
  const events: RunEvent[] = [];
  const sink: EventSink = { emit: (event) => events.push(event), flush: async () => {} };
  return { events, context: { sink, scope: "run", stage: "unknown" } };
}

const dashboardCtx = { ...fakeCtx, jobName: "run-1", dashboardUrl: "https://receiver", dashboardToken: "private-token" };

test("sender retries identical batches in order, respects limits, and sends only metadata", async () => {
  const bodies: string[] = [];
  const headers: unknown[] = [];
  let unblock: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => { unblock = resolve; });
  const sink = createRunEventSink(dashboardCtx, (async (url, opts) => {
    assert.equal(url, "https://receiver/api/runs/run-1/events");
    headers.push(opts?.headers);
    bodies.push(String(opts?.body));
    if (bodies.length === 1) { await waiting; return { status: 503 }; }
    return { status: 204 };
  }) as never)!;
  const root = { sink, scope: "run", stage: "dispatch" };
  const first = startEventSpan(root, "stage", "dispatch")!;
  await new Promise<void>((resolve) => setImmediate(resolve));
  for (let i = 0; i < 260; i++) startEventSpan(root, "tool_call", "read_file")?.transition("passed");
  first.transition("passed");
  unblock!();
  await sink.flush();
  assert.ok(bodies.length >= 3);
  assert.equal(bodies[0], bodies[1], "retry retains the exact event IDs and body");
  assert.equal((headers[0] as Record<string, string>)["X-BOOP-Runner-Token"], "private-token");
  const batches = bodies.slice(1).map((body) => JSON.parse(body).events as RunEvent[]);
  assert.ok(bodies.every((body) => Buffer.byteLength(body) <= 64 * 1024));
  assert.ok(batches.every((batch) => batch.length <= 100));
  const sent = batches.flat();
  assert.equal(sent[0]?.span_id, first.context.spanId);
  assert.ok(sent.length <= 513, "bounded queue drops excess events");
  assert.equal(new Set(sent.map((event) => event.event_id)).size, sent.length);
  assert.ok(!bodies.join("").includes("private-token"));
});

test("reports dropped batches without including their contents", async () => {
  const logs: unknown[] = [];
  const sink = createRunEventSink(dashboardCtx, (async () => ({ status: 503 })) as never,
    (_stage, _message, extra) => { logs.push(extra); })!;
  startEventSpan({ sink, scope: "", stage: "fetch" }, "stage", "fetch");
  await sink.flush();
  assert.deepEqual(logs, [{ count: 1 }]);
});

test("disabled sender does not call the receiver and a stuck receiver has bounded flush", async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const fetcher = (() => { calls++; return new Promise(() => {}); }) as never;
  assert.equal(createRunEventSink({ ...dashboardCtx, dashboardToken: "" }, fetcher), undefined);
  assert.equal(createRunEventSink({ ...dashboardCtx, jobName: "" }, fetcher), undefined);
  assert.equal(calls, 0);
  const sink = createRunEventSink(dashboardCtx, fetcher)!;
  startEventSpan({ sink, scope: "run", stage: "fetch" }, "stage", "fetch");
  const start = Date.now();
  await sink.flush();
  assert.ok(Date.now() - start < 2300);
  assert.ok(calls > 0);
});

test("workflow, custom experts, concurrent model calls and actual tool executions retain parentage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "boop-re-"));
  const upstream = await startUpstream((body) => {
    const toolResults = (body.messages ?? []).filter((m) => m.role === "tool").length;
    if (toolResults === 0) return { kind: "tool", name: "read_file", args: { path: "private-file" } };
    if (toolResults === 1) return { kind: "tool", name: "run_command", args: { command: "private-command" } };
    return { kind: "text", text: "private-response" };
  });
  const { events, context } = recorder();
  const env = {
    OPENROUTER_API_KEY: "k",
    BOOP_LLM_BASE_URL: upstream.baseURL,
    BOOP_OPENCODE_LOCATION: tmp,
    BOOP_OPENCODE_DB: path.join(tmp, "db.sqlite"),
  };
  try {
    const deps = recordingDeps({ runEvents: context, stageMaxAttempts: 1, expertOverrides: {
      "custom-private-content": async (_ctx, expertDeps) => {
        const tools = buildAgentTools({}, {
          paths: { repoDir: "/work/repo" },
          fs: { readFile: async () => { throw new Error("private-file-contents"); } },
          execFile: async () => ({ stdout: "private-command-output", stderr: "", exitCode: 2 }),
        } as never);
        const call = () => callModel("private-prompt", {
          ...expertDeps, model: "openrouter/auto", env, tools, timeoutMs: 10_000,
        });
        await Promise.all([call(), call()]);
        return { findings: [] };
      },
    } });
    const stage = {
      id: "dispatch", retryable: false,
      gate: async () => ({ ok: true as const }),
      run: async (ctx, d) => { await runExperts(["custom-private-content"], ctx, d); },
    };
    await runSubWorkflow([stage] as never, fakeCtx, deps, {}, { _subWorkflowOf: "sniff" });
    const starts = events.filter((e) => e.status === "running");
    const stageStart = starts.find((e) => e.kind === "stage")!;
    const expert = starts.find((e) => e.kind === "expert")!;
    const models = starts.filter((e) => e.kind === "model_call");
    const tools = starts.filter((e) => e.kind === "tool_call");
    assert.equal(expert.parent_span_id, stageStart.span_id);
    assert.equal(stageStart.scope, "sniff");
    assert.ok(events.every((e) => e.scope === "sniff" && e.stage === "dispatch"));
    assert.equal(models.length, 2);
    assert.equal(tools.length, 4);
    assert.equal(new Set(models.map((e) => e.span_id)).size, 2);
    assert.ok(models.every((e) => e.parent_span_id === expert.span_id));
    for (const model of models) {
      assert.equal(tools.filter((e) => e.parent_span_id === model.span_id).length, 2);
      const end = events.find((e) => e.span_id === model.span_id && e.status === "passed")!;
      assert.equal(end.model, "openrouter/auto");
      assert.equal(end.input_tokens, 33);
      assert.equal(end.output_tokens, 9);
    }
    assert.ok(tools.every((tool) => events.some((e) => e.span_id === tool.span_id && e.status === "failed")));
    assert.equal(new Set(events.map((e) => e.event_id)).size, events.length);
    const payload = JSON.stringify(events);
    for (const sensitive of ["private-prompt", "private-response", "private-file", "private-command", "private-content", "private-token"]) {
      assert.ok(!payload.includes(sensitive), sensitive);
    }
  } finally {
    await upstream.close();
    await closeEngine();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a custom __proto__ lens is named as a custom expert event", async () => {
  // SKILLS is a null-prototype catalog, so prototype names never look
  // like built-in skills to expertEventName.
  const { events, context } = recorder();
  const deps = recordingDeps({
    runEvents: context,
    expertOverrides: {
      ["__proto__"]: async () => ({ findings: [] }),
    },
  });
  await runExperts(["__proto__"], fakeCtx, deps, {});
  const expert = events.find((e) => e.kind === "expert" && e.status === "running");
  assert.ok(expert, "the expert span was emitted");
  assert.match(expert.name, /^custom-[0-9a-f]{16}$/);
});

test("a truthy non-function override on a built-in skill keeps its built-in event name", async () => {
  // Dispatch ignores the non-function override and runs the real catalog
  // expert; the span name must follow that same predicate.
  const { events, context } = recorder();
  const routerCalls: Array<{ stage?: unknown }> = [];
  const deps = recordingDeps({
    runEvents: context,
    // Deliberately malformed runtime value: the cast models data that
    // bypassed the typed seam, which is what the guard must reject.
    expertOverrides: {
      "silent-fallbacks": "not-a-function",
    } as unknown as Deps["expertOverrides"],
    callOpenRouter: async (_prompt: string, opts?: { stage?: unknown }) => {
      routerCalls.push({ stage: opts?.stage });
      return {
        text: JSON.stringify({ findings: [] }),
        model: "test-model",
        usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
      };
    },
  });
  await runExperts(["silent-fallbacks"], fakeCtx, deps, {});
  const expert = events.find((e) => e.kind === "expert" && e.status === "running");
  const passed = events.find((e) => e.kind === "expert" && e.status === "passed");
  assert.ok(expert, "the expert span was emitted");
  assert.equal(expert.name, "silent-fallbacks");
  assert.ok(passed, "the expert completed");
  assert.equal(passed.name, "silent-fallbacks");
  assert.deepEqual(routerCalls, [{ stage: "expert:silent-fallbacks" }]);
  assert.equal(
    events.some((e) => e.kind === "expert" && e.status === "failed"),
    false,
    "the malformed override did not fail the expert",
  );
});

test("an inherited override does not replace the built-in catalog expert", async () => {
  // A plain-object map can expose inherited entries. defaultExpert must
  // ignore them just like dispatch does, even when the inherited value
  // is a function.
  const { events, context } = recorder();
  let inheritedCalls = 0;
  const inherited = async () => {
    inheritedCalls++;
    return { findings: [] };
  };
  const expertOverrides = Object.create({
    "silent-fallbacks": inherited,
  }) as Deps["expertOverrides"];
  const routerCalls: Array<{ stage?: unknown }> = [];
  const deps = recordingDeps({
    runEvents: context,
    expertOverrides,
    callOpenRouter: async (_prompt: string, opts?: { stage?: unknown }) => {
      routerCalls.push({ stage: opts?.stage });
      return {
        text: JSON.stringify({ findings: [] }),
        model: "test-model",
        usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
      };
    },
  });
  await runExperts(["silent-fallbacks"], fakeCtx, deps, {});
  assert.equal(inheritedCalls, 0, "the inherited function must not be invoked");
  assert.deepEqual(routerCalls, [{ stage: "expert:silent-fallbacks" }]);
  const passed = events.find((e) => e.kind === "expert" && e.status === "passed");
  assert.ok(passed, "the catalog expert completed");
  assert.equal(passed.name, "silent-fallbacks");
});

test("macro and nested stages retain the exact workflow scope and stage pair", async () => {
  const { events, context } = recorder();
  const deps = recordingDeps({ runEvents: context });
  await runStages({ ...fakeCtx }, deps, {
    makeOctokit: () => fakeOctokit(),
    runNarrator: async () => fakeReview(),
  }, {});
  const macro = events.find((e) => e.kind === "stage" && e.stage === "sniff" && e.status === "running")!;
  const dispatch = events.find((e) => e.kind === "stage" && e.stage === "packet-dispatch" && e.status === "running")!;
  assert.equal(macro.scope, "");
  assert.equal(dispatch.scope, "sniff");
  assert.equal(dispatch.parent_span_id, macro.span_id);
  for (const expert of events.filter((e) => e.kind === "expert")) {
    assert.equal(expert.scope, "sniff");
    assert.equal(expert.stage, "packet-dispatch");
    assert.equal(expert.parent_span_id, dispatch.span_id);
  }
});

test("stage retries and expert failures are explicit without changing partial-review behavior", async () => {
  const { events, context } = recorder();
  let attempts = 0;
  const deps = recordingDeps({
    runEvents: context, stageMaxAttempts: 2, sleep: async () => {},
    expertOverrides: { custom: async () => { throw new Error("sensitive error"); } },
  });
  const stage = {
    id: "dispatch", retryable: true,
    gate: async () => ({ ok: true as const }),
    run: async (ctx, d) => {
      if (attempts++ === 0) throw new Error("sensitive retry error");
      const result = await runExperts(["custom"], ctx, d);
      assert.equal(result.failed.length, 1);
    },
  };
  await runSubWorkflow([stage] as never, fakeCtx, deps, {}, { _subWorkflowOf: "sniff" });
  assert.deepEqual(events.filter((e) => e.kind === "stage").map((e) => e.status), ["running", "retrying", "passed"]);
  assert.deepEqual(events.filter((e) => e.kind === "expert").map((e) => e.status), ["running", "failed"]);
  assert.ok(!JSON.stringify(events).includes("sensitive"));
});

test("failed model call is recorded without error text or invented usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "boop-re-fail-"));
  const { events, context } = recorder();
  try {
    await assert.rejects(callModel("prompt", {
      model: "openrouter/no-such-model",
      env: {
        OPENROUTER_API_KEY: "key",
        BOOP_OPENCODE_LOCATION: tmp,
        BOOP_OPENCODE_DB: path.join(tmp, "db.sqlite"),
      },
      runEvents: context,
    }));
    assert.deepEqual(events.map((e) => e.status), ["running", "failed"]);
    assert.equal(events[1]?.model, undefined);
    assert.equal(events[1]?.input_tokens, undefined);
    assert.ok(!JSON.stringify(events).includes("no-such-model"));
  } finally {
    await closeEngine();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
