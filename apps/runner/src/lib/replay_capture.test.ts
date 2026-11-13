// #1004: the recorder → replay-loader round trip.
//
// The artifact writer and the replay loader are separate modules. This
// test feeds bytes and ledger rows the real ArtifactsRuntime produced
// into the replay loader, so a filename or serialization drift between
// the two fails here instead of only in a live replay.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createArtifactsRuntime } from "./artifacts.ts";
import { callModel } from "./llm/call.ts";
import { openReplayRuntime } from "./replay.ts";
import type { FetchLike } from "../types.ts";

type Captured = {
  kind: string;
  filename: string;
  key: string;
};

const encoder = new TextEncoder();

test("runtime-captured prompt/response/tool artifacts load and replay", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-replay-capture-"));
  try {
    const files = new Map<string, Uint8Array>();
    const keys = new Map<string, Captured>();
    const modelCalls: Record<string, unknown>[] = [];
    const toolCalls: Record<string, unknown>[] = [];
    const fetchImpl = (async (url: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
      const method = init?.method ?? "GET";
      let body: Record<string, unknown> = {};
      if (typeof init?.body === "string") {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      if (url.endsWith("/artifacts/presign")) {
        const kind = String(body.kind ?? "");
        const filename = String(body.filename ?? "");
        const key = `job/${kind}/${filename}`;
        keys.set(key, { kind, filename, key });
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              url: `https://objects.test/${key}`,
              key,
              retention_days: 90,
              expires_at: new Date().toISOString(),
            }),
        };
      }
      if (method === "PUT") {
        const key = url.replace("https://objects.test/", "");
        const bytes =
          typeof init?.body === "string"
            ? encoder.encode(init.body)
            : init?.body instanceof Uint8Array
              ? init.body
              : encoder.encode(JSON.stringify(init?.body ?? null));
        files.set(key, bytes);
        return { status: 200, text: async () => "" };
      }
      if (url.endsWith("/model-calls")) {
        modelCalls.push(body);
        return { status: 204, text: async () => "" };
      }
      if (url.endsWith("/tool-calls")) {
        toolCalls.push(body);
        return { status: 204, text: async () => "" };
      }
      return { status: 204, text: async () => "" };
    }) as FetchLike;

    const runtime = createArtifactsRuntime(
      {
        jobName: "boop-capture-1",
        dashboardUrl: "http://receiver.test",
        dashboardToken: "job-token",
      },
      { fetchImpl, log: () => {}, errlog: () => {} },
    );

    await runtime.recordPromptResponse({
      stage: "narrate",
      prompt: "recorded prompt",
      response: { text: "recorded response", id: "req-capture-1" },
      tokenUsage: { prompt_tokens: 3, completion_tokens: 4, cost: 0.01 },
      model: "capture-model",
      temperature: 0.1,
    });
    const toolResult = {
      exitCode: 0,
      signal: null,
      errorName: null,
      stdout: "captured stdout\n",
      stderr: "",
      stdoutBytes: 16,
      stderrBytes: 0,
    };
    await runtime.recordToolInvocation({
      tool: "run_command",
      args: { command: "echo captured" },
      exitCode: 0,
      stdout: JSON.stringify(toolResult),
      stderr: "",
    });

    assert.equal(modelCalls.length, 1, "one model-call ledger row");
    assert.equal(toolCalls.length, 1, "one tool-call ledger row");

    // Materialize exactly what the receiver would store: the ledger
    // rows as JSONL and the uploaded bodies under the ledger filenames.
    const artifactsDir = path.join(dir, "artifacts");
    await fs.mkdir(artifactsDir, { recursive: true });
    for (const call of modelCalls) {
      for (const field of ["request_filename", "response_filename"] as const) {
        const filename = String(call[field] ?? "");
        const captured = [...keys.values()].find((entry) => entry.filename === filename);
        assert.ok(captured, `no presign capture for ${filename}`);
        const bytes = files.get(captured.key);
        assert.ok(bytes, `no PUT bytes for ${filename}`);
        await fs.writeFile(path.join(artifactsDir, filename), bytes);
      }
    }
    for (const call of toolCalls) {
      const filename = String(call["output_filename"] ?? "");
      const captured = [...keys.values()].find((entry) => entry.filename === filename);
      assert.ok(captured, `no presign capture for ${filename}`);
      const bytes = files.get(captured.key);
      assert.ok(bytes, `no PUT bytes for ${filename}`);
      await fs.writeFile(path.join(artifactsDir, filename), bytes);
    }
    await fs.writeFile(
      path.join(dir, "model-calls.jsonl"),
      modelCalls.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await fs.writeFile(
      path.join(dir, "tool-calls.jsonl"),
      toolCalls.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

    const replay = await openReplayRuntime(dir);
    const result = await callModel("recorded prompt", {
      model: "capture-model",
      env: { BOOP_LLM_PROVIDER: "custom" },
      replay,
      temperature: 0.1,
      log: () => {},
      errlog: () => {},
    });
    assert.equal(result.text, "recorded response");
    assert.equal(result.requestId, "req-capture-1");

    const tool = await replay.tool("run_command", { command: "echo captured" });
    assert.deepEqual(tool, toolResult);

    const report = replay.report();
    assert.equal(report.model_hits, 1);
    assert.equal(report.tool_hits, 1);
    assert.equal(report.model_misses + report.tool_misses, 0);
    assert.equal(report.unused_model_calls.length + report.unused_tool_calls.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
