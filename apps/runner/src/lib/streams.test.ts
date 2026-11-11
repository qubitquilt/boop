// Tests for the BOOP-65 stream sinks: the JSONL written by the model
// call when deps.streamSink is set, the partial stream that survives a
// thrown / timed-out call, the summary digest, and the no-sink path.
//
// The call-path tests run the real embedded OpenCode host against a
// local OpenAI-compatible upstream (see
// lib/opencode/loop_upstream_test_helpers.ts), so the events are the
// ones production writes.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { callAgent } from "./llm/call.ts";
import { closeEngine } from "./llm/host.ts";
import { startUpstream, type Reply } from "./opencode/loop_upstream_test_helpers.ts";
import {
  buildStreamSummary,
  makeStreamSink,
  openStreamSink,
  parseStreamLines,
  STREAM_SUMMARY_MAX_BYTES,
  withStreamSink,
  type StreamMetaFile,
} from "./streams.ts";
import type { Deps } from "../types.ts";

async function freshDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-streams-${prefix}-`));
}

// Digest fixture: one tool call, one reasoning block, one message.
const SDK_EVENTS: unknown[] = [
  { type: "turn.start", turnNumber: 0, timestamp: 1 },
  {
    type: "response.output_item.added",
    item: { type: "function_call", callId: "call_1", name: "read_file", arguments: "" },
  },
  {
    type: "response.output_item.done",
    item: { type: "function_call", callId: "call_1", name: "read_file", arguments: '{"path":"src/x.ts"}' },
  },
  { type: "tool.call_output", output: { callId: "call_1", output: "file contents here" } },
  { type: "response.reasoning_text.delta", itemId: "r_1", delta: "I should read the file first" },
  { type: "response.output_text.delta", itemId: "m_1", delta: "The diff looks fine to me" },
  { type: "turn.end", turnNumber: 0, timestamp: 3 },
];

// One real model call against the local upstream. The engine is
// process-wide, so every test gets its own location + database and
// closes it afterwards.
async function callWithSink(
  tmp: string,
  stage: string,
  script: (body: never, index: number) => Reply,
  opts: { streamSink?: boolean; timeoutMs?: number } = {},
) {
  const upstream = await startUpstream(script as never);
  const location = path.join(tmp, "loc");
  const sink = opts.streamSink === false
    ? undefined
    : makeStreamSink({ streamsDir: path.join(tmp, "run-1"), runId: "run-1" }, stage);
  try {
    const result = await callAgent("p", {
      model: "openrouter/auto",
      env: {
        OPENROUTER_API_KEY: "k",
        BOOP_LLM_BASE_URL: upstream.baseURL,
        BOOP_OPENCODE_LOCATION: location,
        BOOP_OPENCODE_DB: path.join(location, "db.sqlite"),
      },
      stage,
      timeoutMs: opts.timeoutMs ?? 5000,
      log: () => {},
      errlog: () => {},
      ...(sink ? { streamSink: sink } : {}),
    });
    return { result, upstream };
  } finally {
    await upstream.close();
    await closeEngine();
  }
}

test("streams: a successful call writes JSONL, a digest, and meta", async () => {
  const tmp = await freshDir("success");
  try {
    await callWithSink(tmp, "walkthrough", (_b, i) =>
      i === 0
        ? { kind: "tool", name: "run_command", args: { command: "echo hi" } }
        : { kind: "text", text: "final answer" },
    );
    const jsonlPath = path.join(tmp, "run-1", "walkthrough", "walkthrough.jsonl");
    const raw = await fs.readFile(jsonlPath, "utf8");
    const parsed = parseStreamLines(raw);
    assert.ok(parsed.length > 0, "the call wrote at least one event");
    assert.ok(parsed.some((r) => r.event.type === "tool.call_output"), "the tool result is recorded");
    assert.ok(parsed.some((r) => r.event.type === "response.output_text.delta"), "the answer text is recorded");

    const summary = await fs.readFile(
      path.join(tmp, "run-1", "walkthrough", "walkthrough.summary.md"),
      "utf8",
    );
    assert.match(summary, /# walkthrough — stream summary/);
    assert.match(summary, /Tool calls \(1\)/);
    const meta = JSON.parse(
      await fs.readFile(path.join(tmp, "run-1", "walkthrough", "meta.json"), "utf8"),
    ) as StreamMetaFile;
    assert.equal(meta.schema, "boop-stream-meta/v1");
    assert.equal(meta.stage, "walkthrough");
    assert.equal(meta.events, parsed.length);
    assert.equal(meta.bytes, Buffer.byteLength(raw));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: a failed call keeps the events it already wrote", async () => {
  const tmp = await freshDir("throw");
  try {
    await assert.rejects(
      callWithSink(tmp, "scenario-walk", (_b, i) =>
        i === 0
          ? { kind: "tool", name: "run_command", args: { command: "echo hi" } }
          : { kind: "status", status: 400, body: JSON.stringify({ error: { message: "boom" } }) },
      ),
      /completion failed|boom/,
    );
    const jsonlPath = path.join(tmp, "run-1", "scenario-walk", "scenario-walk.jsonl");
    const raw = await fs.readFile(jsonlPath, "utf8");
    const parsed = parseStreamLines(raw);
    assert.ok(parsed.length > 0, "the tool events before the failure survived");
    assert.ok(parsed.some((r) => r.event.type === "tool.call_output"));
    const meta = JSON.parse(
      await fs.readFile(path.join(tmp, "run-1", "scenario-walk", "meta.json"), "utf8"),
    ) as StreamMetaFile;
    assert.equal(meta.events, parsed.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: a timed-out call propagates the timeout and still writes meta", async () => {
  const tmp = await freshDir("abort");
  try {
    await assert.rejects(
      callWithSink(tmp, "narrate", () => ({ kind: "hang" }), { timeoutMs: 400 }),
      (err: unknown) => (err as Error).name === "TimeoutError",
    );
    const meta = JSON.parse(
      await fs.readFile(path.join(tmp, "run-1", "narrate", "meta.json"), "utf8"),
    ) as StreamMetaFile;
    assert.equal(meta.stage, "narrate");
    assert.ok(meta.finishedAt >= meta.startedAt);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: no sink writes nothing", async () => {
  const tmp = await freshDir("nosink");
  try {
    const { result } = await callWithSink(tmp, "walkthrough", () => ({ kind: "text", text: "final answer" }), {
      streamSink: false,
    });
    assert.equal(result.text, "final answer");
    const entries = await fs.readdir(tmp);
    assert.deepEqual(entries.filter((e) => e !== "loc"), [], "nothing written when no sink is configured");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: withStreamSink is a no-op without streamsDir/runId and builds a sink with them", () => {
  const base = { log: () => {} } as unknown as Deps;
  assert.equal(withStreamSink(base, "walkthrough"), base, "same deps object when streams are off");
  const on = withStreamSink(
    { ...base, streamsDir: "/tmp/x", runId: "r1" } as Deps,
    "walkthrough",
  );
  assert.deepEqual(on.streamSink, {
    path: path.join("/tmp/x", "walkthrough", "walkthrough.jsonl"),
    runId: "r1",
    stage: "walkthrough",
  });
  assert.equal(makeStreamSink({ streamsDir: "/tmp/x", runId: "r1" }, ""), null);
});

test("streams: summary digest lists tool calls (args, result, duration), reasoning, messages", async () => {
  const tmp = await freshDir("digest");
  try {
    const sink = await openStreamSink(
      makeStreamSink({ streamsDir: path.join(tmp, "run-9"), runId: "run-9" }, "api-surface")!,
      Date.now(),
    );
    for (const event of SDK_EVENTS) {
      await sink.writeEvent(event);
    }
    const stats = await sink.finish();
    const summary = await fs.readFile(
      path.join(tmp, "run-9", "api-surface", "api-surface.summary.md"),
      "utf8",
    );
    // Tool call row: name, args preview, result preview, duration.
    assert.match(summary, /### `read_file` — \d+ms/);
    assert.match(summary, /args: ```\{"path":"src\/x\.ts"\}```/);
    assert.match(summary, /file contents here/);
    // Reasoning block: length + first 200 chars.
    assert.match(summary, /Reasoning \(1\)/);
    assert.match(summary, /28 chars — I should read the file first/);
    // Message delta: text + length.
    assert.match(summary, /25 chars — The diff looks fine to me/);
    // Turn timeline with timestamp offsets.
    assert.match(summary, /turn\.start #0/);
    assert.match(summary, /turn\.end #0/);
    assert.equal(stats.events, SDK_EVENTS.length);
    assert.equal(stats.summaryBytes, Buffer.byteLength(summary));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: summary digest truncates at the 100 KB cap", async () => {
  const tmp = await freshDir("cap");
  try {
    const sink = await openStreamSink(
      makeStreamSink({ streamsDir: path.join(tmp, "run-c"), runId: "run-c" }, "deep")!,
      Date.now(),
    );
    // ~900 tool-call items × ~250 bytes each renders well past the
    // cap; the digest must be cut exactly at 100 KB + marker.
    for (let i = 0; i < 900; i++) {
      await sink.writeEvent({
        type: "response.output_item.added",
        item: {
          type: "function_call",
          callId: `call_${i}`,
          name: "run_command",
          arguments: JSON.stringify({ cmd: `echo ${"x".repeat(120)} ${i}` }),
        },
      });
    }
    const stats = await sink.finish();
    assert.equal(stats.summaryTruncated, true);
    assert.ok(
      stats.summaryBytes <= STREAM_SUMMARY_MAX_BYTES,
      `summary must be capped (got ${stats.summaryBytes})`,
    );
    const summary = await fs.readFile(
      path.join(tmp, "run-c", "deep", "deep.summary.md"),
      "utf8",
    );
    assert.match(summary, /summary truncated at 100 KB/);
    assert.ok(stats.overCap === undefined, "well under the 1 MB jsonl soft cap");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: digest renders defensively from garbage events", () => {
  // Non-object events, missing fields, torn lines — the digest
  // must never throw.
  const summary = buildStreamSummary("stage", [
    { t: 0, event: { type: "response.created" } },
    { t: 5, event: { foo: "bar" } },
    { t: 7, event: { type: "tool.call_output" } },
    { t: 9, event: "not-an-object" as unknown as Record<string, unknown> },
  ]);
  assert.match(summary, /# stage — stream summary/);
  assert.match(summary, /events: 4/);
  assert.match(summary, /_no tool calls_/);
  assert.match(summary, /_no reasoning deltas_/);
});
