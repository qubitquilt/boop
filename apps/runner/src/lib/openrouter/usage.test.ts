import { test } from "node:test";
import assert from "node:assert/strict";

import { extractAggregateUsage, extractUsage } from "./usage.ts";

test("extractUsage maps the OpenResponses usage shape to snake_case", () => {
  const usage = extractUsage({
    usage: {
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      cost: 0.002,
      inputTokensDetails: { cachedTokens: 3, cacheWriteTokens: 1 },
      outputTokensDetails: { reasoningTokens: 2 },
    },
  });
  assert.equal(usage.prompt_tokens, 12);
  assert.equal(usage.completion_tokens, 4);
  assert.equal(usage.total_tokens, 16);
  assert.equal(usage.cost, 0.002);
  assert.equal(usage.cached_tokens, 3);
  assert.equal(usage.cache_write_tokens, 1);
  assert.equal(usage.reasoning_tokens, 2);
});

test("extractUsage accepts the older chat shape and the cost split", () => {
  const usage = extractUsage({
    usage: {
      promptTokens: 5,
      completionTokens: 6,
      totalTokens: 11,
      costDetails: { upstreamInferencePromptCost: 0.1, upstreamInferenceCompletionsCost: 0.2 },
    },
  });
  assert.equal(usage.prompt_tokens, 5);
  assert.equal(usage.completion_tokens, 6);
  assert.equal(usage.cost_prompt_usd, 0.1);
  assert.equal(usage.cost_completion_usd, 0.2);
});

test("extractUsage zero-fills a missing usage block", () => {
  assert.deepEqual(extractUsage(undefined), {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cost: 0,
  });
});

test("extractAggregateUsage maps the loop totals", () => {
  const usage = extractAggregateUsage({
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    cost: 0.01,
    cachedTokens: 2,
    reasoningTokens: 1,
  });
  assert.equal(usage.prompt_tokens, 10);
  assert.equal(usage.completion_tokens, 5);
  assert.equal(usage.total_tokens, 15);
  assert.equal(usage.cost, 0.01);
  assert.equal(usage.cached_tokens, 2);
  assert.equal(usage.reasoning_tokens, 1);
});
