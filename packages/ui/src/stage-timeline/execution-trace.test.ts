import { expect, test } from "bun:test";
import { buildExecutionTree, type ExecutionEvent } from "./execution-trace";

function event(overrides: Partial<ExecutionEvent>): ExecutionEvent {
  return {
    sequence: 1,
    event_id: "event-1",
    span_id: "span-1",
    kind: "expert",
    status: "running",
    scope: "sniff",
    stage: "dispatch",
    name: "deep",
    recorded_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

test("folds transitions and nests recorded tool calls under their expert", () => {
  const tree = buildExecutionTree([
    event({ sequence: 1, span_id: "stage", kind: "stage", name: "dispatch" }),
    event({ sequence: 2, span_id: "expert", parent_span_id: "stage" }),
    event({ sequence: 3, span_id: "tool", parent_span_id: "expert", kind: "tool_call", name: "read_file" }),
    event({ sequence: 4, span_id: "tool", parent_span_id: "expert", kind: "tool_call", name: "read_file", status: "passed", duration_ms: 10 }),
    event({ sequence: 5, span_id: "expert", parent_span_id: "stage", status: "failed" }),
  ]);
  expect(tree).toHaveLength(1);
  expect(tree[0]?.event.status).toBe("failed");
  expect(tree[0]?.children[0]?.event.name).toBe("read_file");
  expect(tree[0]?.children[0]?.event.status).toBe("passed");
});

test("keeps orphaned and cyclic spans visible instead of inventing parents", () => {
  const tree = buildExecutionTree([
    event({ span_id: "a", parent_span_id: "b" }),
    event({ sequence: 2, span_id: "b", parent_span_id: "a" }),
    event({ sequence: 3, span_id: "c", parent_span_id: "missing", status: "unknown" }),
  ]);
  expect(tree.map((span) => span.event.span_id)).toEqual(["a", "b", "c"]);
  expect(tree[2]?.event.status).toBe("unknown");
});
