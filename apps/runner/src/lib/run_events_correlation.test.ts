import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { OpenRouter } from "@openrouter/agent";
import { createArtifactsRuntime } from "./artifacts.ts";
import { callOpenRouter } from "./openrouter/sdk.ts";
import { buildAgentTools } from "./tools.ts";
import { createRunEventSink, linkArtifact, startEventSpan, type EventSink, type RunEvent } from "./run_events.ts";

const ctx = { jobName: "job", dashboardUrl: "https://receiver", dashboardToken: "private-token" };

function harness(fail?: "response" | "tool_invocation" | "index" | "wrong_key" | "transport") {
  const events: RunEvent[] = [];
  const logs: unknown[] = [];
  const blobs = new Map<string, Record<string, unknown>>();
  const indexed = new Set<string>();
  const locations = new Map<string, { stage?: string; scope?: string }>();
  const presigns: Array<{ kind: string; filename: string }> = [];
  const fetchImpl = async (url: string, init: { method?: string; body?: unknown }) => {
    if (fail === "transport") throw new Error("private-transport-error https://private-url?private-token");
    if (url.endsWith("/presign")) {
      const body = JSON.parse(String(init.body)) as { kind: string; filename: string };
      presigns.push(body);
      if (body.kind === fail) return { status: 400, text: async () => "" };
      const key = fail === "wrong_key" ? "unrelated.json" : `tenant/repo/job/${body.kind}/${body.filename}`;
      return { status: 200, text: async () => JSON.stringify({ url: `https://storage/${body.filename}`, key }) };
    }
    if (init.method === "PUT") {
      const filename = url.split("/").at(-1)!;
      blobs.set(filename, JSON.parse(new TextDecoder().decode(init.body as Uint8Array)));
      return { status: 200, text: async () => "" };
    }
    if (url.endsWith("/index")) {
      if (fail === "index") return { status: 400, text: async () => "" };
      const body = JSON.parse(String(init.body)) as { key: string; stage?: string; scope?: string };
      const filename = body.key.split("/").at(-1)!;
      indexed.add(filename);
      locations.set(filename, { stage: body.stage, scope: body.scope });
      return { status: 204, text: async () => "" };
    }
    throw new Error("unexpected request with private-error");
  };
  const log = (...args: unknown[]) => logs.push(args);
  const runtime = createArtifactsRuntime(ctx, { fetchImpl: fetchImpl as never, log, errlog: log });
  const sink: EventSink = { emit: (event) => events.push(event), flush: async () => {} };
  return { events, logs, blobs, indexed, locations, presigns, runtime, sink };
}

test("concurrent model and real tool spans link exactly to their indexed artifacts", async () => {
  const h = harness();
  const tools = buildAgentTools({}, {
    paths: { repoDir: "/work/repo" }, artifacts: h.runtime,
    fs: { readFile: async () => "private-file" },
    execFile: async (_bin, args) => {
      const command = args[1] as string;
      await new Promise((resolve) => setTimeout(resolve, command.endsWith("a") ? 20 : 1));
      return { stdout: `private-output-${command}`, stderr: "", exitCode: 0 };
    },
  } as never);
  const invoke = (id: string) => callOpenRouter(`private-prompt-${id}`, {
    model: "provider/model", env: { OPENROUTER_API_KEY: "private-key" },
    artifacts: h.runtime, runEvents: { sink: h.sink, scope: "sniff", stage: id }, tools,
    callModel: async (request) => {
      const req = request as { tools: Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }>; hooks: { PostModelCall: Array<{ handler: (payload: unknown) => void }> } };
      return {
        getText: async () => {
          const run = req.tools.find((tool) => tool.function.name === "run_command")!;
          await Promise.all(["a", "b"].map((suffix) => run.function.execute({ command: `echo ${id}-${suffix}` })));
          req.hooks.PostModelCall[0]!.handler({ responseId: `response-${id}`, model: "provider/model", durationMs: 3 });
          return `private-response-${id}`;
        },
        getResponse: async () => ({ id: `response-${id}`, model: "provider/model" }),
        getReasoningStream: async function* () { if (id === "first") yield "private-reasoning-first"; },
      };
    },
  });
  await Promise.all([invoke("first"), invoke("second")]);
  await h.runtime.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));

  const linkedModels = h.events.filter((event) => event.kind === "model_call" && event.artifact_kind === "response");
  const linkedTools = h.events.filter((event) => event.kind === "tool_call" && event.artifact_kind === "tool_invocation");
  assert.equal(linkedModels.length, 2);
  assert.equal(linkedTools.length, 4);
  assert.equal(new Set([...linkedModels, ...linkedTools].map((event) => event.artifact_filename)).size, 6);
  for (const model of linkedModels) {
    assert.ok(h.indexed.has(model.artifact_filename!));
    const payload = h.blobs.get(model.artifact_filename!)!;
    const response = payload.response as { id: string; text: string; reasoning?: string[]; reasoning_scope?: string };
    const id = response.id.replace("response-", "");
    assert.equal(response.text, `private-response-${id}`);
    assert.deepEqual(h.locations.get(model.artifact_filename!), { stage: id, scope: "sniff" });
    if (id === "first") {
      assert.deepEqual(response.reasoning, ["private-reasoning-first"]);
      assert.equal(response.reasoning_scope, "agent_call");
    } else assert.equal(response.reasoning, undefined);
    const agentId = model.name === "openrouter-agent" ? model.span_id : model.parent_span_id;
    const parent = h.events.find((event) => event.span_id === agentId && event.status === "running")!;
    const childTools = linkedTools.filter((event) => event.parent_span_id === parent.span_id);
    assert.equal(childTools.length, 2);
    const commands = new Set<string>();
    for (const tool of childTools) {
      assert.ok(h.indexed.has(tool.artifact_filename!));
      assert.deepEqual(h.locations.get(tool.artifact_filename!), { stage: id, scope: "sniff" });
      const toolPayload = h.blobs.get(tool.artifact_filename!)!;
      const command = (toolPayload.args as { command: string }).command;
      commands.add(command);
      assert.equal(JSON.parse(toolPayload.stdout as string).stdout, `private-output-${command}`);
    }
    assert.deepEqual(commands, new Set([`echo ${id}-a`, `echo ${id}-b`]));
  }
  assert.equal(h.presigns.filter((item) => item.kind === "tool_invocation").length, 4, "existing tool hooks must not duplicate uploads");
  for (const secret of ["private-prompt", "private-output", "private-response", "private-reasoning", "private-key", "private-token"]) {
    assert.ok(!JSON.stringify(h.events).includes(secret));
    assert.ok(!JSON.stringify(h.logs).includes(secret));
  }
});

test("real SDK response ID joins the recorded final response span", async () => {
  const h = harness();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "private-provider-id", object: "response", created_at: 1700000000, completed_at: 1700000000,
        status: "completed", model: "provider/model",
        output: [{ type: "message", id: "msg-1", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "private-answer", annotations: [] }] }],
        error: null, incomplete_details: null, instructions: null, metadata: null,
        parallel_tool_calls: false, temperature: null, tool_choice: "auto", tools: [],
        frequency_penalty: null, presence_penalty: null, top_p: null,
        usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await callOpenRouter("prompt", {
      model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
      client: new OpenRouter({ apiKey: "key", serverURL: `http://127.0.0.1:${address.port}` }),
      runEvents: { sink: h.sink, scope: "sniff", stage: "narrate" },
    });
    await h.runtime.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const event = h.events.find((item) => item.name === "openrouter" && item.artifact_kind === "response")!;
    assert.ok(event);
    assert.equal((h.blobs.get(event.artifact_filename!)!.response as { text: string }).text, "private-answer");
    assert.deepEqual(h.locations.get(event.artifact_filename!), { scope: "sniff", stage: "narrate" });
    assert.ok(!JSON.stringify(h.events).includes("private"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("multi-turn reasoning belongs to the agent span, not the final model turn", async () => {
  const h = harness();
  await callOpenRouter("prompt", {
    model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
    runEvents: { sink: h.sink, scope: "", stage: "narrate" },
    callModel: async (request) => {
      const hook = (request as { hooks: { PostModelCall: Array<{ handler: (v: unknown) => void }> } }).hooks.PostModelCall[0]!.handler;
      return {
        getText: async () => {
          hook({ responseId: "first-id", model: "provider/model", durationMs: 1 });
          hook({ responseId: "final-id", model: "provider/model", durationMs: 2 });
          return "final response";
        },
        getResponse: async () => ({ id: "final-id", model: "provider/model" }),
        getReasoningStream: async function* () { yield "first-turn"; yield "final-turn"; },
      };
    },
  });
  await h.runtime.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const ref = h.events.find((event) => event.artifact_kind === "response")!;
  assert.equal(ref.name, "openrouter-agent");
  assert.ok(!h.events.some((event) => event.name === "openrouter" && event.artifact_filename));
  const response = h.blobs.get(ref.artifact_filename!)!.response as { reasoning: string[] };
  assert.deepEqual(response.reasoning, ["first-turn", "final-turn"]);
});

test("missing or ambiguous response identity never guesses a model artifact link", async () => {
  for (const mode of ["missing", "mismatch", "duplicate"] as const) {
    const h = harness();
    await callOpenRouter("prompt", {
      model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
      runEvents: { sink: h.sink, scope: "", stage: "narrate" },
      callModel: async (request) => {
        const hook = (request as { hooks: { PostModelCall: Array<{ handler: (v: unknown) => void }> } }).hooks.PostModelCall[0]!.handler;
        return {
          getText: async () => {
            if (mode !== "missing") hook({ responseId: mode === "mismatch" ? "other" : "same", model: "provider/model", durationMs: 1 });
            if (mode === "duplicate") hook({ responseId: "same", model: "provider/model", durationMs: 1 });
            return "response";
          },
          getResponse: async () => ({ id: "same", model: "provider/model" }),
        };
      },
    });
    await h.runtime.flush();
    assert.equal(h.events.some((event) => event.artifact_filename), false, mode);
    assert.equal(h.presigns.filter((item) => item.kind === "response").length, 1);
  }
});

test("failed tool execution captures its error only in its artifact", async () => {
  const h = harness();
  const tools = buildAgentTools({}, { paths: { repoDir: "/work/repo" }, artifacts: h.runtime,
    fs: { readFile: async () => { throw new Error("private-tool-error"); } }, execFile: async () => ({}) } as never);
  await callOpenRouter("prompt", {
    model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
    runEvents: { sink: h.sink, scope: "", stage: "narrate" }, tools,
    callModel: async (request) => {
      const req = request as { tools: Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }> };
      return { getText: async () => {
        await assert.rejects(req.tools.find((tool) => tool.function.name === "read_file")!.function.execute({ path: "private-path" }));
        return "ok";
      }, getResponse: async () => ({ model: "provider/model" }) };
    },
  });
  await h.runtime.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const event = h.events.find((item) => item.kind === "tool_call" && item.artifact_filename)!;
  assert.equal(event.status, "failed");
  const payload = h.blobs.get(event.artifact_filename!)!;
  assert.deepEqual(payload.args, { path: "private-path" });
  assert.equal(payload.stderr, "private-tool-error");
  assert.ok(!JSON.stringify(h.events).includes("private"));
  assert.ok(!JSON.stringify(h.logs).includes("private"));
});

test("failed artifact uploads and missing keys never advertise references or fail the call", async () => {
  for (const failure of ["response", "tool_invocation", "index", "wrong_key", "transport"] as const) {
    const h = harness(failure);
    const tools = buildAgentTools({}, { paths: { repoDir: "/work/repo" }, artifacts: h.runtime,
      fs: { readFile: async () => "private-data" }, execFile: async () => ({}) } as never);
    const result = await callOpenRouter("private-prompt", {
      model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
      runEvents: { sink: h.sink, scope: "", stage: "narrate" }, tools,
      callModel: async (request) => {
        const req = request as { tools: Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }>; hooks: { PostModelCall: Array<{ handler: (v: unknown) => void }> } };
        return { getText: async () => {
          await req.tools.find((tool) => tool.function.name === "read_file")!.function.execute({ path: "file" });
          req.hooks.PostModelCall[0]!.handler({ responseId: "id", model: "provider/model", durationMs: 1 });
          return "ok";
        }, getResponse: async () => ({ id: "id", model: "provider/model" }) };
      },
    });
    assert.equal(result.text, "ok");
    await h.runtime.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const failedKind = failure === "response" || failure === "tool_invocation" ? failure : undefined;
    assert.equal(h.events.some((event) => event.artifact_kind && (!failedKind || event.artifact_kind === failedKind)), false);
    assert.ok(!JSON.stringify(h.logs).includes("private"));
  }
});

test("direct optional tools tolerate throwing and rejecting artifact adapters", async () => {
  for (const mode of ["throw", "reject"] as const) {
    const tools = buildAgentTools({ featureFlags: { code_history: true } }, {
      paths: { repoDir: "/work/repo" },
      artifacts: { recordToolInvocation: () => {
        if (mode === "throw") throw new Error("private-capture-error");
        return Promise.reject(new Error("private-capture-error"));
      } },
      fs: { readFile: async () => "" }, execFile: async () => ({ stdout: "history", exitCode: 0 }),
    } as never) as Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }>;
    const output = await tools.find((item) => item.function.name === "git_log")!.function.execute({ path: "file" }) as { stdout: string };
    assert.equal(output.stdout, "history");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

test("optional direct tool capture accepts absent stderr and remains best-effort", async () => {
  const h = harness();
  const tools = buildAgentTools({ featureFlags: { code_history: true } }, {
    paths: { repoDir: "/work/repo" }, artifacts: h.runtime,
    fs: { readFile: async () => "" }, execFile: async () => ({ stdout: "private-history", exitCode: 1 }),
  } as never) as Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }>;
  const output = await tools.find((item) => item.function.name === "git_log")!.function.execute({ path: "file" }) as { exitCode: number };
  assert.equal(output.exitCode, 1);
  await h.runtime.flush();
  const entry = h.runtime.indexEntries().find((item) => item.kind === "tool_invocation")!;
  assert.ok(entry);
  assert.equal(h.blobs.get(entry.filename)?.stderr, "");
});

test("event flush includes late successful links but remains bounded for stuck captures", async () => {
  const bodies: string[] = [];
  const sink = createRunEventSink(ctx as never, (async (_url, options) => {
    bodies.push(String(options?.body));
    return { status: 204 };
  }) as never)!;
  const span = startEventSpan({ sink, scope: "", stage: "narrate" }, "model_call", "openrouter")!;
  const filename = "model-12345678-1234-1234-1234-123456789abc-response.json";
  let resolve!: (value: { kind: "response"; filename: string }) => void;
  const pending = new Promise<{ kind: "response"; filename: string }>((done) => { resolve = done; });
  linkArtifact(span, "passed", pending);
  const flush = sink.flush();
  resolve({ kind: "response", filename });
  await flush;
  assert.ok(bodies.join("").includes(filename));

  const stuck = createRunEventSink(ctx as never, (async () => ({ status: 204 })) as never)!;
  stuck.track!(new Promise(() => {}));
  const started = Date.now();
  await stuck.flush();
  assert.ok(Date.now() - started < 2300);
});

test("reasoning capture is bounded, optional, and never changes model request controls", async () => {
  const h = harness();
  const result = await callOpenRouter("prompt", {
    model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts: h.runtime,
    callModel: async (request) => {
      assert.equal(Object.hasOwn(request as object, "reasoning"), false);
      return {
        getText: async () => "ok", getResponse: async () => ({ model: "provider/model" }),
        getReasoningStream: async function* () {
          yield "r".repeat(300_000);
          yield "tail";
          throw new Error("private-stream-error");
        },
      };
    },
  });
  assert.equal(result.text, "ok");
  assert.equal(result.reasoning!.join("").length, 262_144);
  await h.runtime.flush();
  const response = [...h.blobs.values()].find((value) => value.response)?.response as { reasoning: string[]; reasoning_truncated: boolean };
  assert.equal(response.reasoning.join("").length, 262_144);
  assert.equal(response.reasoning_truncated, true);
  assert.ok(!JSON.stringify(h.logs).includes("private-stream-error"));
});

test("throwing and rejecting artifact adapters do not change tool success or failure", async () => {
  for (const mode of ["throw", "reject"] as const) {
    const events: RunEvent[] = [];
    const fail = () => {
      if (mode === "throw") throw new Error("private-artifact-error");
      return Promise.reject(new Error("private-artifact-error"));
    };
    const artifacts = { recordToolInvocation: fail, recordPromptResponse: fail } as never;
    const tools = buildAgentTools({}, {
      paths: { repoDir: "/work/repo" }, artifacts,
      fs: { readFile: async () => { throw new Error("private-read-error"); } },
      execFile: async () => ({ stdout: "private-output", stderr: "private-stderr", exitCode: 7 }),
    } as never);
    const result = await callOpenRouter("prompt", {
      model: "provider/model", env: { OPENROUTER_API_KEY: "key" }, artifacts, tools,
      runEvents: { sink: { emit: (event) => events.push(event), flush: async () => {} }, scope: "", stage: "narrate" },
      callModel: async (request) => {
        const req = request as { tools: Array<{ function: { name: string; execute: (args: unknown) => Promise<unknown> } }> };
        return { getText: async () => {
          const output = await req.tools.find((tool) => tool.function.name === "run_command")!.function.execute({ command: "false" }) as { exitCode: number };
          assert.equal(output.exitCode, 7);
          await assert.rejects(req.tools.find((tool) => tool.function.name === "read_file")!.function.execute({ path: "file" }), /private-read-error/);
          return "ok";
        }, getResponse: async () => ({ model: "provider/model" }) };
      },
    });
    assert.equal(result.text, "ok");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(events.filter((event) => event.kind === "tool_call" && event.status === "failed").length, 2);
    assert.equal(events.some((event) => event.artifact_filename), false);
    assert.ok(!JSON.stringify(events).includes("private"));
  }
});
