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

test("an unmeasured criterion with met: false counts against met but is not a failure", () => {
  // The API always serializes `met`, including false for an unmeasured
  // criterion; only a measured criterion can block the goal.
  const progress = goalAcceptanceProgress([
    result({ confidence: undefined, met: false, answer: "Not measured", evidence: [] }),
  ]);
  expect(progress).toEqual({ met: 0, total: 1, blocked: false });
  expect(displayGoalState("active", progress)).toBe("active");
});

test("a borderline float64 confidence that rounds up in float32 stays NOT met", () => {
  // A float64 confidence a hair under the threshold (e.g. 0.7999999999999999)
  // would round up to the threshold if cast to float32 on the wire.
  // With float64 on the wire, re-derivation agrees with the stored met.
  const progress = goalAcceptanceProgress([
    result({ confidence: 0.7999999999999999, threshold: 0.8, met: false, answer: "Near the line" }),
  ]);
  expect(progress).toEqual({ met: 0, total: 1, blocked: true });
  expect(displayGoalState("active", progress)).toBe("blocked");
});

test("a measured borderline criterion trusts the stored met over the wire number", () => {
  // A float64 confidence a hair under 0.8 rounds to 0.8 on a narrower
  // wire format, but the receiver's met=false is authoritative.
  const progress = goalAcceptanceProgress([
    result({ confidence: 0.8, threshold: 0.8, met: false, answer: "Near the line" }),
  ]);
  expect(progress).toEqual({ met: 0, total: 1, blocked: true });
  expect(displayGoalState("active", progress)).toBe("blocked");
});
