import assert from "node:assert/strict";
import test from "node:test";

import { summarizeUsage } from "./usage.ts";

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
