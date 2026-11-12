import { test } from "node:test";
import assert from "node:assert/strict";

import { buildTelemetry, emptyTelemetry, stripOpenRouterPrefix } from "./telemetry.ts";

test("buildTelemetry maps usage onto the dashboard shape", () => {
  const t = buildTelemetry({
    text: "irrelevant",
    model: "minimax/minimax-m3",
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 153,
      cost: 0.001,
      cached_tokens: 8,
      reasoning_tokens: 3,
    },
    requestId: "resp-1",
    durationMs: 4321,
  });
  assert.equal(t.model, "minimax/minimax-m3");
  assert.equal(t.provider, "openrouter");
  assert.equal(t.inputTokens, 100);
  assert.equal(t.outputTokens, 50);
  assert.equal(t.totalTokens, 153);
  assert.equal(t.reasoningTokens, 3);
  assert.equal(t.cacheReadTokens, 8);
  assert.equal(t.cacheWriteTokens, 0);
  assert.equal(t.costUsd, 0.001);
  assert.equal(t.requestId, "resp-1");
  assert.equal(t.durationMs, 4321);
  assert.equal(t.stepCount, 1);
});

test("buildTelemetry forwards the cost split and BYOK/server-tool fields", () => {
  const t = buildTelemetry({
    model: "m",
    usage: {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      cost: 0.005,
      cost_prompt_usd: 0.0008,
      cost_completion_usd: 0.004,
      cost_upstream_usd: 0.0051,
      is_byok: true,
      server_tool_calls_executed: 0,
      server_tool_calls_requested: 0,
    },
    requestId: "chatcmpl-x",
  });
  assert.equal(t.costPromptUsd, 0.0008);
  assert.equal(t.costCompletionUsd, 0.004);
  assert.equal(t.costUpstreamUsd, 0.0051);
  assert.equal(t.isByok, true);
  assert.equal(t.requestId, "chatcmpl-x");
});

test("buildTelemetry defaults the split to zero and accepts snake_case usage", () => {
  const t = buildTelemetry({
    model: "m",
    usage: {
      prompt_tokens: 1,
      completion_tokens: 2,
      cost: 0.0001,
      cost_prompt_usd: 0.00005,
      cost_completion_usd: 0.00005,
      cost_upstream_usd: 0.00011,
      is_byok: false,
    },
  });
  assert.equal(t.costUsd, 0.0001);
  assert.equal(t.costPromptUsd, 0.00005);
  assert.equal(t.isByok, false);
});

test("buildTelemetry honours a multi-step callResult and handles absent input", () => {
  assert.equal(
    buildTelemetry({ model: "m", usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 }, stepCount: 4 }).stepCount,
    4,
  );
  assert.deepEqual(buildTelemetry(undefined), emptyTelemetry());
  assert.deepEqual(buildTelemetry(null), emptyTelemetry());
});

test("stripOpenRouterPrefix removes only the provider prefix", () => {
  assert.equal(stripOpenRouterPrefix("openrouter/minimax/minimax-m3"), "minimax/minimax-m3");
  assert.equal(stripOpenRouterPrefix("minimax/minimax-m3"), "minimax/minimax-m3");
  assert.equal(stripOpenRouterPrefix(null), "");
});
