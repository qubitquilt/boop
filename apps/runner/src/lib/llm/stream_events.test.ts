import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizeEvent } from "./stream_events.ts";

const S = "ses_1";

test("text and reasoning deltas map to the digest shapes", () => {
  assert.deepEqual(normalizeEvent({ type: "session.text.delta", data: { sessionID: S, assistantMessageID: "m1", delta: "hi" } }, S), [
    { type: "response.output_text.delta", itemId: "m1", delta: "hi" },
  ]);
  assert.deepEqual(normalizeEvent({ type: "session.reasoning.delta", data: { sessionID: S, assistantMessageID: "m1", delta: "why" } }, S), [
    { type: "response.reasoning_text.delta", itemId: "m1", delta: "why" },
  ]);
});

test("tool input and result map to a call row with its output", () => {
  const started = normalizeEvent({ type: "session.tool.input.started", data: { sessionID: S, id: "c1", name: "read_file" } }, S);
  assert.deepEqual(started, [
    { type: "response.output_item.added", item: { type: "function_call", callId: "c1", name: "read_file", arguments: "" } },
  ]);
  const ended = normalizeEvent({ type: "session.tool.input.ended", data: { sessionID: S, id: "c1", name: "read_file", input: { path: "a" } } }, S);
  assert.deepEqual(ended, [
    { type: "response.output_item.done", item: { type: "function_call", callId: "c1", name: "read_file", arguments: '{"path":"a"}' } },
  ]);
  const ok = normalizeEvent({ type: "session.tool.success", data: { sessionID: S, id: "c1", content: [{ type: "text", text: "body" }] } }, S);
  assert.deepEqual(ok, [{ type: "tool.call_output", output: { callId: "c1", output: "body" } }]);
});

test("steps map to turns and other sessions are ignored", () => {
  assert.deepEqual(normalizeEvent({ type: "session.step.started", data: { sessionID: S, ordinal: 2 } }, S), [
    { type: "turn.start", turnNumber: 2 },
  ]);
  assert.deepEqual(normalizeEvent({ type: "session.text.delta", data: { sessionID: "other", delta: "x" } }, S), []);
  assert.deepEqual(normalizeEvent({ type: "session.created", data: { sessionID: S } }, S), []);
});
