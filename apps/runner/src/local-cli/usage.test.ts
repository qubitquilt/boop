import assert from "node:assert/strict";
import test from "node:test";

import { summarizeUsage, sumRunLogUsage } from "./usage.ts";

test("usage totals include expert, decision, and orchestrator telemetry", () => {
  const totals = summarizeUsage({
    lens: [
      {
        lens: "api-surface",
        model: "test",
        provider: "test",
        inputTokens: 100,
        outputTokens: 20,
        costUsd: 0.01,
      },
    ],
    decisions: [
      {
        lens: "decisions:verdict",
        model: "test",
        provider: "test",
        inputTokens: 50,
        outputTokens: 10,
        costUsd: 0.005,
      },
    ],
    orchestrator: {
      lens: "orchestrator",
      model: "test",
      provider: "test",
      inputTokens: 200,
      outputTokens: 40,
      costUsd: 0.02,
    },
  });

  assert.deepEqual(totals, {
    costUsd: 0.035,
    inputTokens: 350,
    outputTokens: 70,
  });
});

test("sumRunLogUsage sums only opencode completion lines and skips non-JSON and marker lines", () => {
  const totals = sumRunLogUsage([
    "not valid json",
    JSON.stringify({
      level: "INFO",
      stage: "logs",
      msg: "run.jsonl truncated, dropped first 12 lines",
    }),
    JSON.stringify({
      level: "INFO",
      stage: "openrouter",
      msg: "completion",
      inputTokens: 999,
      outputTokens: 999,
      costUsd: 9.99,
    }),
    JSON.stringify({
      level: "INFO",
      stage: "opencode",
      msg: "request",
      inputTokens: 500,
      outputTokens: 0,
      costUsd: 0,
    }),
    JSON.stringify({
      level: "INFO",
      stage: "opencode",
      msg: "completion",
      inputTokens: 120,
      outputTokens: 30,
      costUsd: 0.015,
    }),
    JSON.stringify({
      level: "INFO",
      stage: "opencode",
      msg: "completion",
      inputTokens: 80,
      outputTokens: 20,
    }),
  ]);

  assert.deepEqual(totals, {
    calls: 2,
    costUsd: 0.015,
    inputTokens: 200,
    outputTokens: 50,
  });
});

test("sumRunLogUsage returns zero calls when no completion lines are present", () => {
  assert.deepEqual(
    sumRunLogUsage([
      "truncated",
      JSON.stringify({
        level: "INFO",
        stage: "logs",
        msg: "run.jsonl truncated, dropped first 3 lines",
      }),
    ]),
    { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 },
  );
});
