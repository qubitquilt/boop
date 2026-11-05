import { test } from "node:test";
import assert from "node:assert/strict";
import { callOpenRouter } from "./openrouter/sdk.ts";
import { resetDecisionBreaker, resolveDecider } from "./decisions/client.ts";
import type { EventSink, RunEvent } from "./run_events.ts";

test("SDK completion hooks produce one usage record per real model response", async () => {
  const events: RunEvent[] = [];
  const sink: EventSink = { emit: (e) => events.push(e), flush: async () => {} };
  await callOpenRouter("private prompt", {
    model: "provider/requested",
    env: { OPENROUTER_API_KEY: "secret" },
    runEvents: { sink, scope: "sniff", stage: "narrate" },
    callModel: async (request) => {
      const hook = (request as { hooks: { PostModelCall: Array<{ handler: (v: unknown) => void }> } }).hooks.PostModelCall[0]!.handler;
      return {
        getText: async () => {
          hook({ model: "provider/first", durationMs: 11, usage: { inputTokens: 4, outputTokens: 2, cost: 0.1 }, responseId: "private-response-id" });
          hook({ model: "provider/second", durationMs: 20 });
          return "private response";
        },
        getResponse: async () => ({ model: "provider/second" }),
        getUsage: async () => ({ modelCalls: 2, inputTokens: 4, outputTokens: 2, cost: 0.1 }),
        getToolCalls: async () => [{ name: "read_file", arguments: "secret" }],
      };
    },
  });
  const parent = events.find((e) => e.name === "openrouter-agent" && e.status === "running")!;
  const completed = events.filter((e) => e.name === "openrouter" && e.status === "passed");
  assert.equal(completed.length, 2);
  assert.ok(completed.every((e) => e.parent_span_id === parent.span_id));
  assert.equal(completed[0]?.model, "provider/first");
  assert.equal(completed[0]?.cost_usd, 0.1);
  assert.equal(completed[1]?.model, "provider/second");
  assert.equal(completed[1]?.input_tokens, undefined);
  assert.equal(completed[1]?.cost_usd, undefined);
  assert.equal(events.find((e) => e.span_id === parent.span_id && e.status === "passed")?.cost_usd, undefined);
  assert.equal(events.some((e) => e.kind === "tool_call"), false, "reported calls are not execution hooks");
  assert.ok(!JSON.stringify(events).includes("private"));
});

test("decision HTTP attempts carry actual stage and only provider-reported usage", async () => {
  resetDecisionBreaker();
  const events: RunEvent[] = [];
  const sink: EventSink = { emit: (e) => events.push(e), flush: async () => {} };
  const decider = await resolveDecider({ runEvents: { sink, spanId: "stage-span", scope: "sniff", stage: "classify" } }, {},
    (async () => ({ ok: true, status: 200, json: async () => ({
      model: "provider/decision", answers: { q: { type: "noul", noul: 0.8 } }, usage: { input_tokens: 5 },
    }) })) as never);
  await decider({ state: "private input", questions: { q: { type: "noul", instructions: "private question" } } },
    { env: { OPENROUTER_API_KEY: "key" }, retryBudgetMs: 0 });
  assert.deepEqual(events.map((e) => e.status), ["running", "passed"]);
  assert.ok(events.every((e) => e.scope === "sniff" && e.stage === "classify" && e.parent_span_id === "stage-span"));
  assert.equal(events[1]?.model, "provider/decision");
  assert.equal(events[1]?.input_tokens, 5);
  assert.equal(events[1]?.output_tokens, undefined);
  assert.ok(!JSON.stringify(events).includes("private"));
  resetDecisionBreaker();
});
