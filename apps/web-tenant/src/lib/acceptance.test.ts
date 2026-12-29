import { expect, test } from "bun:test";
import type { AcceptanceResult } from "@boop/api-client/tenant";
import {
  acceptanceCriteriaFromResults,
  displayGoalState,
  goalAcceptanceProgress,
} from "./acceptance";

const NOW = "2026-12-29T00:00:00Z";

function result(overrides: Partial<AcceptanceResult> = {}): AcceptanceResult {
  return {
    run_id: "run-1",
    attempt: 1,
    dimension: "ticket-completion",
    question: "Does the change deliver what the ticket asked for?",
    threshold: 0.8,
    answer: "Delivered",
    confidence: 0.91,
    met: true,
    evidence: ["Delivered"],
    recorded_at: NOW,
    ...overrides,
  };
}

test("acceptance criteria carry question, verdict, confidence, threshold and evidence", () => {
  const criteria = acceptanceCriteriaFromResults([
    result({ evidence: ["Delivered", "Linked issue #42"] }),
  ]);
  expect(criteria).toEqual([
    {
      dimension: "ticket-completion",
      question: "Does the change deliver what the ticket asked for?",
      threshold: 0.8,
      confidence: 0.91,
      met: true,
      evidence: ["Delivered", "Linked issue #42"],
    },
  ]);
});

test("one failing criterion drops progress by one and blocks the goal", () => {
  const progress = goalAcceptanceProgress([
    result({ dimension: "ticket-completion", confidence: 0.91, met: true }),
    result({
      dimension: "code-correctness",
      question: "Is the change correct and safe to merge?",
      confidence: 0.62,
      met: false,
      answer: "Two findings block the change.",
      evidence: ["Two findings block the change.", "Nil pointer dereference"],
    }),
  ]);
  expect(progress).toEqual({ met: 1, total: 2, blocked: true });
  expect(displayGoalState("active", progress)).toBe("blocked");
  expect(displayGoalState("draft", progress)).toBe("blocked");
  // The workspace's terminal decisions are never overridden by a derived reading.
  expect(displayGoalState("met", progress)).toBe("met");
  expect(displayGoalState("abandoned", progress)).toBe("abandoned");
});

test("an unmeasured criterion counts against met but is not a failure", () => {
  const progress = goalAcceptanceProgress([
    result({ confidence: undefined, met: false, answer: "Not measured", evidence: [] }),
  ]);
  expect(progress).toEqual({ met: 0, total: 1, blocked: false });
  expect(displayGoalState("active", progress)).toBe("active");
});
