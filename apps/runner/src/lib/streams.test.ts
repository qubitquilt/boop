// Tests for the BOOP-315 stream sinks: the JSONL written by
// callOpenRouter when deps.streamSink is set, the partial stream
// that survives a thrown / aborted call, the summary digest, and
// the no-sink no-op path.
//
// The fake callModel mirrors the @openrouter/agent 0.11 ModelResult
// surface the sink drains: getFullResponsesStream() yields the raw
// SDK events (response.created, output_item.added/done, reasoning
// and text deltas, tool.call_output, turn.start/end,
// response.completed) while getText()/getResponse() resolve (or
// throw, for the failure cases).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { callOpenRouter } from "./openrouter.ts";
import {
  buildStreamSummary,
  makeStreamSink,
  openStreamSink,
  parseStreamLines,
  STREAM_SUMMARY_MAX_BYTES,
  withStreamSink,
  type StreamMetaFile,
} from "./streams.ts";
import type { CallDeps, Deps } from "../types.ts";

async function freshDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-streams-${prefix}-`));
}

// A representative slice of the SDK's StreamEvents union plus the
// agent SDK's own turn + tool-result events (the shapes verified in
// node_modules/@openrouter/agent/esm/lib/tool-types.d.ts).
const SDK_EVENTS: unknown[] = [
  { type: "response.created", sequenceNumber: 0, response: { id: "resp_1", model: "m" } },
  { type: "turn.start", turnNumber: 0, timestamp: 1 },
  {
    type: "response.output_item.added",
    outputIndex: 0,
    sequenceNumber: 1,
    item: { type: "function_call", callId: "call_1", name: "read_file", arguments: '{"path":"src/x.ts"}' },
  },
  { type: "response.function_call_arguments.delta", delta: '"path":"src/x.ts"', itemId: "call_1", sequenceNumber: 2 },
  {
    type: "response.output_item.done",
    outputIndex: 0,
    sequenceNumber: 3,
    item: { type: "function_call", callId: "call_1", name: "read_file", arguments: '{"path":"src/x.ts"}' },
  },
  {
    type: "tool.call_output",
    timestamp: 2,
    output: { type: "function_call_output", callId: "call_1", output: "file contents here" },
  },
  { type: "response.output_item.added", outputIndex: 1, sequenceNumber: 4, item: { type: "reasoning", itemId: "r_1" } },
  { type: "response.reasoning_text.delta", itemId: "r_1", delta: "I should read the file first", sequenceNumber: 5 },
  { type: "response.output_item.added", outputIndex: 2, sequenceNumber: 6, item: { type: "message", itemId: "m_1", role: "assistant" } },
  { type: "response.output_text.delta", itemId: "m_1", delta: "The diff looks fine to me", sequenceNumber: 7 },
  { type: "response.completed", sequenceNumber: 8, response: { id: "resp_1", usage: {} } },
  { type: "turn.end", turnNumber: 0, timestamp: 3 },
];

// makeStreamingFakeCallModel returns a deps.callModel fake whose
// ModelResult yields `events` from getFullResponsesStream() and then
// optionally throws (streamThrows), while getText()/getResponse()
// either resolve with `text` or throw `textError`. This mirrors the
// three outcomes the sink must survive: clean completion, mid-stream
// SDK error, and abort.
function makeStreamingFakeCallModel({
  events = SDK_EVENTS,
  text = "final answer",
  textError = null as Error | null,
  streamThrowsAfter,
}: {
  events?: unknown[];
  text?: string;
  textError?: Error | null;
  streamThrowsAfter?: number;
} = {}) {
  const sent: Array<{ request: unknown; options: unknown }> = [];
  const fn = (request: unknown, options: unknown) => {
    sent.push({ request, options });
    async function* stream() {
      const limit =
        typeof streamThrowsAfter === "number" ? streamThrowsAfter : events.length;
      for (let i = 0; i < limit; i++) {
        yield events[i];
      }
      if (typeof streamThrowsAfter === "number") {
        throw new Error("stream blew up mid-flight");
      }
    }
    return {
      getText: async () => {
        if (textError) throw textError;
        return text;
      },
      getResponse: async () => {
        if (textError) throw textError;
        return {
          id: "resp_1",
          model: "m",
          output: [{ type: "message", content: [{ type: "output_text", text }] }],
        };
      },
      getFullResponsesStream: stream,
    };
  };
  return { fn, sent };
}

function sinkDeps(opts: {
  streamsDir: string;
  runId?: string;
  stage?: string;
  callModel: CallDeps["callModel"];
}): CallDeps {
  return {
    model: "test-model",
    env: { OPENROUTER_API_KEY: "k" },
    callModel: opts.callModel,
    log: () => {},
    errlog: () => {},
    streamSink: makeStreamSink(
      { streamsDir: opts.streamsDir, runId: opts.runId ?? "run-1" },
      opts.stage ?? "walkthrough",
    )!,
  };
}

test("streams: jsonl written on success — one line per SDK event, plus summary + meta", async () => {
  const tmp = await freshDir("success");
  try {
    const fake = makeStreamingFakeCallModel();
    const result = await callOpenRouter("p", sinkDeps({ streamsDir: path.join(tmp, "run-1"), callModel: fake.fn }));
    assert.equal(result.text, "final answer");
    const jsonlPath = path.join(tmp, "run-1", "walkthrough", "walkthrough.jsonl");
    const raw = await fs.readFile(jsonlPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    assert.equal(lines.length, SDK_EVENTS.length, "one JSONL line per SDK event");
    // Each line: { t, event } with the raw SDK shape intact.
    const parsed = parseStreamLines(raw);
    assert.equal(parsed.length, SDK_EVENTS.length);
    assert.equal(parsed[0]!.event.type, "response.created");
    assert.equal(typeof parsed[0]!.t, "number");
    // The raw event fields survive verbatim (no schema invention).
    const added = parsed.find((r) => r.event.type === "response.output_item.added");
    const item = added?.event.item as { type: string; name: string } | undefined;
    assert.equal(item?.type, "function_call");
    assert.equal(item?.name, "read_file");
    // Summary + meta exist next to the JSONL.
    const summary = await fs.readFile(
      path.join(tmp, "run-1", "walkthrough", "walkthrough.summary.md"),
      "utf8",
    );
    assert.match(summary, /# walkthrough — stream summary/);
    assert.match(summary, /Tool calls \(1\)/);
    const metaRaw = await fs.readFile(
      path.join(tmp, "run-1", "walkthrough", "meta.json"),
      "utf8",
    );
    const meta = JSON.parse(metaRaw) as StreamMetaFile;
    assert.equal(meta.schema, "boop-stream-meta/v1");
    assert.equal(meta.stage, "walkthrough");
    assert.equal(meta.events, SDK_EVENTS.length);
    assert.equal(meta.bytes, Buffer.byteLength(raw));
    assert.equal(meta.summaryTruncated, undefined);
    assert.equal(meta.overCap, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: partial stream preserved when the SDK throws after N events", async () => {
  const tmp = await freshDir("throw");
  try {
    const N = 5;
    // Mirror the real SDK's mid-loop failure: the event stream dies
    // after N events AND the call itself fails (getText rejects).
    const fake = makeStreamingFakeCallModel({
      streamThrowsAfter: N,
      textError: new Error("stream blew up mid-flight"),
    });
    // The SDK error surfaces normally (wrapped shape).
    await assert.rejects(
      callOpenRouter("p", sinkDeps({ streamsDir: path.join(tmp, "run-1"), stage: "scenario-walk", callModel: fake.fn })),
      /OpenRouter completion failed|stream blew up/,
    );
    const jsonlPath = path.join(tmp, "run-1", "scenario-walk", "scenario-walk.jsonl");
    const raw = await fs.readFile(jsonlPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    assert.equal(lines.length, N, "N events → N JSONL lines survive the throw");
    const meta = JSON.parse(
      await fs.readFile(path.join(tmp, "run-1", "scenario-walk", "meta.json"), "utf8"),
    ) as StreamMetaFile;
    assert.equal(meta.events, N);
    // The digest still renders from the partial stream.
    const summary = await fs.readFile(
      path.join(tmp, "run-1", "scenario-walk", "scenario-walk.summary.md"),
      "utf8",
    );
    assert.match(summary, /events: 5/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: AbortError leaves the partial stream and propagates unchanged", async () => {
  const tmp = await freshDir("abort");
  try {
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    const fake = makeStreamingFakeCallModel({ streamThrowsAfter: 3, textError: abortErr });
    // AbortErrors propagate unchanged (the orchestrator recognises
    // the timeout-kill shape by name).
    await assert.rejects(
      callOpenRouter("p", sinkDeps({ streamsDir: path.join(tmp, "run-1"), stage: "narrate", callModel: fake.fn })),
      (err: unknown) => (err as Error).name === "AbortError",
    );
    const raw = await fs.readFile(
      path.join(tmp, "run-1", "narrate", "narrate.jsonl"),
      "utf8",
    );
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    assert.equal(lines.length, 3, "partial stream preserved on abort");
    const meta = JSON.parse(
      await fs.readFile(path.join(tmp, "run-1", "narrate", "meta.json"), "utf8"),
    ) as StreamMetaFile;
    assert.equal(meta.events, 3);
    assert.ok(meta.finishedAt >= meta.startedAt);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("streams: streamSink absent — no files, no errors, call succeeds", async () => {
  const tmp = await freshDir("nosink");
  try {
    const fake = makeStreamingFakeCallModel();
    const result = await callOpenRouter("p", {
      model: "test-model",
      env: { OPENROUTER_API_KEY: "k" },
      callModel: fake.fn,
      log: () => {},
      errlog: () => {},
    });
    assert.equal(result.text, "final answer");
    const entries = await fs.readdir(tmp);
    assert.deepEqual(entries, [], "nothing written when no sink is configured");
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
