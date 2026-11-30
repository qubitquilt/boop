import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  applySessionSpec,
  assertRegistered,
  dispatchToolCall,
  FINAL_TURN_NOTICE,
  makeSessionSpec,
  refreshBudget,
  type ContextEvent,
} from "./bridge.ts";
import { tool, type ToolWrapper } from "../tool_def.ts";

function ctxEvent(native: string[]): ContextEvent {
  const tools: ContextEvent["tools"] = {};
  for (const name of native) tools[name] = { description: "native", input: {} };
  return { system: [{ type: "text", text: "OPENCODE CORE" }], tools, options: {} };
}

const echo = (over: Partial<Parameters<typeof tool>[0]> = {}): ToolWrapper =>
  tool({
    name: "read_file",
    description: "read",
    inputSchema: z.object({ path: z.string() }),
    execute: async ({ path }: { path: string }) => ({ path }),
    ...over,
  });

test("the context hook keeps only the caller's tools and replaces the system prompt", () => {
  const spec = makeSessionSpec([echo()], { stepCap: 5, system: "CALLER", temperature: 0.1 });
  const ev = ctxEvent(["shell", "edit", "read", "webfetch"]);
  applySessionSpec(ev, spec);
  assert.deepEqual(Object.keys(ev.tools), ["read_file"]);
  assert.deepEqual(ev.system, [{ type: "text", text: "CALLER" }]);
  assert.equal(ev.options.temperature, 0.1);
});

test("OpenRouter request options are written by name and cannot clobber typed options", () => {
  const spec = makeSessionSpec([echo()], {
    stepCap: 5,
    temperature: 0.1,
    maxOutputTokens: 100,
    reasoningEffort: "low",
    openRouterRequest: {
      provider: { data_collection: "deny" },
      models: ["primary", "fallback"],
      // A reintroduced generic spread would copy these onto options.
      temperature: 0.9,
      maxTokens: 999,
      reasoningEffort: "high",
    } as never,
  });
  const ev = ctxEvent([]);
  applySessionSpec(ev, spec);
  assert.deepEqual(ev.options, {
    temperature: 0.1,
    maxTokens: 100,
    reasoningEffort: "low",
    provider: { data_collection: "deny" },
    models: ["primary", "fallback"],
  });
});

test("past the step cap, or once forced final, no tools are offered", () => {
  const spec = makeSessionSpec([echo()], { stepCap: 1 });
  const first = ctxEvent([]);
  applySessionSpec(first, spec);
  assert.deepEqual(Object.keys(first.tools), ["read_file"]);
  const second = ctxEvent([]);
  applySessionSpec(second, spec);
  assert.deepEqual(Object.keys(second.tools), [], "the step after the cap has no tools");

  const forced = makeSessionSpec([echo()], { stepCap: 9 });
  forced.forceFinal = true;
  const ev = ctxEvent([]);
  applySessionSpec(ev, forced);
  assert.deepEqual(Object.keys(ev.tools), []);
});

test("the final turn says the answer is due", () => {
  // The tools are removed at the cap to force the final answer, and
  // the model has to know that: a reasoning model that spends the
  // last turn thinking ends the session with no text at all, and the
  // run reports an empty answer instead of a review.
  const spec = makeSessionSpec([echo()], { stepCap: 1, system: "CALLER" });
  const first = ctxEvent([]);
  applySessionSpec(first, spec);
  assert.deepEqual(
    first.system,
    [{ type: "text", text: "CALLER" }],
    "no notice while the tools are still there",
  );

  const last = ctxEvent([]);
  applySessionSpec(last, spec);
  assert.equal(last.system.length, 2);
  assert.equal(last.system[1]?.text, FINAL_TURN_NOTICE);
  assert.match(String(last.system[1]?.text), /final turn/);

  // A budget stop reaches the same turn: the answer is due there too.
  const forced = makeSessionSpec([echo()], { stepCap: 9, system: "CALLER" });
  forced.forceFinal = true;
  const ev = ctxEvent([]);
  applySessionSpec(ev, forced);
  assert.equal(ev.system.at(-1)?.text, FINAL_TURN_NOTICE);
});

test("refreshBudget trips only past a cap and only with a reader", async () => {
  const spec = makeSessionSpec([], { stepCap: 3 });
  await refreshBudget(spec);
  assert.equal(spec.forceFinal, undefined, "no budget, no reader: nothing trips");

  spec.budget = { maxCostUsd: 1 };
  spec.readUsage = async () => ({ cost: 0.5, tokens: 0 });
  await refreshBudget(spec);
  assert.equal(spec.forceFinal, undefined, "under the cap stays open");

  spec.readUsage = async () => ({ cost: 1.5, tokens: 0 });
  await refreshBudget(spec);
  assert.equal(spec.forceFinal, true, "over the cap forces the final turn");
});

test("assertRegistered refuses a tool name the host did not register", () => {
  assert.doesNotThrow(() => assertRegistered(["run_command", "edit_learnings"]));
  assert.throws(() => assertRegistered(["shell"]), /tool "shell" is not in RUNNER_TOOL_NAMES/);
  assert.throws(() => makeSessionSpec([echo({ name: "bogus" })], { stepCap: 1 }), /"bogus"/);
});

test("dispatch validates input before running the tool", async () => {
  let ran = false;
  const spec = makeSessionSpec(
    [echo({ execute: async () => { ran = true; return {}; } })],
    { stepCap: 1 },
  );
  const out = await dispatchToolCall(spec, "read_file", { path: 7 });
  assert.equal(ran, false);
  assert.match(out.content, /invalid arguments for read_file/);
});

test("dispatch returns a per-tool timeout as a failed result", async () => {
  const spec = makeSessionSpec(
    [echo({ timeoutMs: 20, execute: () => new Promise(() => undefined) })],
    { stepCap: 1 },
  );
  const out = await dispatchToolCall(spec, "read_file", { path: "x" });
  assert.match(out.content, /read_file timed out after 20ms/);
});

test("dispatch caps concurrent runs of one tool at maxConcurrency", async () => {
  let active = 0;
  let peak = 0;
  const work = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return { ok: true };
  };
  const spec = makeSessionSpec([echo({ maxConcurrency: 2, execute: work })], { stepCap: 1 });
  await Promise.all(Array.from({ length: 6 }, (_, i) => dispatchToolCall(spec, "read_file", { path: `p${i}` })));
  assert.equal(peak, 2, "no more than two runs in flight");
});

test("a thrown tool error comes back as an error result, not a crash", async () => {
  const spec = makeSessionSpec(
    [echo({ execute: async () => { throw new Error("boom"); } })],
    { stepCap: 1 },
  );
  const out = await dispatchToolCall(spec, "read_file", { path: "x" });
  assert.deepEqual(JSON.parse(out.content), { error: "boom" });
});
