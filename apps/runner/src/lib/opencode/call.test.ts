// Integration tests for the OpenCode-backed model call.
//
// These run the real embedded host (in-process, no listener) against a
// local OpenAI-compatible upstream. The session loop, native-tool
// removal, tool dispatch, usage mapping and error shapes are the
// production paths; only the network endpoint is fake.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { callAgent, type AgentCallDeps } from "./call.ts";
import { SessionRegistry, createHost, type Host } from "./host.ts";
import { tool, type ToolWrapper } from "../tool_def.ts";
import { startUpstream, type ModelRequest, type Reply, type Upstream } from "./loop_upstream_test_helpers.ts";

type Harness = {
  host: Host;
  registry: SessionRegistry;
  upstream: Upstream;
  dir: string;
  deps: (extra?: Partial<AgentCallDeps>) => AgentCallDeps;
  close: () => Promise<void>;
};

async function harness(script: (body: ModelRequest, i: number) => Reply): Promise<Harness> {
  const upstream = await startUpstream(script);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boop-oc-call-"));
  const registry = new SessionRegistry();
  const host = await createHost({
    providerID: "openrouter",
    apiKey: "sk-or-test-key",
    baseURL: upstream.baseURL,
    databasePath: path.join(dir, "opencode.db"),
    locationDirectory: dir,
    registry,
    onError: () => undefined,
  });
  return {
    host,
    registry,
    upstream,
    dir,
    deps: (extra = {}) => ({
      host,
      registry,
      providerID: "openrouter",
      model: "openrouter/auto",
      locationDirectory: dir,
      stepCap: 10,
      timeoutMs: 30_000,
      ...extra,
    }),
    close: async () => {
      await host.close();
      await upstream.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

function runCommand(calls: string[]): ToolWrapper {
  return tool({
    name: "run_command",
    description: "run a command",
    inputSchema: z.object({ command: z.string() }),
    execute: async ({ command }: { command: string }) => {
      calls.push(command);
      return { exitCode: 0, stdout: `ran ${command}` };
    },
  });
}

function toolMessages(body: ModelRequest | undefined): string[] {
  return ((body?.messages ?? []) as Array<{ role: string; content?: unknown }>)
    .filter((m) => m.role === "tool")
    .map((m) => String(m.content));
}

test("runs the tool loop, returns the final answer, and sums usage", async () => {
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "run_command", args: { command: "echo hi" } } : { kind: "text", text: "DONE" },
  );
  try {
    const calls: string[] = [];
    const result = await callAgent(
      "review this",
      h.deps({ tools: [runCommand(calls)], system: "SYSTEM ONLY", temperature: 0.2 }),
    );
    assert.equal(result.text, "DONE");
    assert.deepEqual(calls, ["echo hi"]);
    assert.equal(result.stepCount, 2);
    assert.equal(result.usage.prompt_tokens, 22);
    assert.equal(result.usage.completion_tokens, 6);

    const first = h.upstream.requests[0]!;
    assert.deepEqual((first.tools ?? []).map((t) => t.function.name), ["run_command"]);
    assert.equal((first.messages ?? [])[0]?.content, "SYSTEM ONLY");
    assert.equal(first.temperature, 0.2);
  } finally {
    await h.close();
  }
});

test("a native shell tool is never offered and cannot run", async () => {
  const marker = path.join(os.tmpdir(), `boop-native-shell-${process.pid}-${Date.now()}`);
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "shell", args: { command: `touch ${marker}` } } : { kind: "text", text: "DONE" },
  );
  try {
    const result = await callAgent("review", h.deps({ tools: [runCommand([])] }));
    assert.equal(result.text, "DONE");
    const offered = (h.upstream.requests[0]?.tools ?? []).map((t) => t.function.name);
    assert.deepEqual(offered, ["run_command"]);
    await assert.rejects(fs.access(marker), "native shell must not have executed");
  } finally {
    await h.close();
  }
});

test("invalid tool arguments are refused without running the tool", async () => {
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "run_command", args: { command: 42 } } : { kind: "text", text: "DONE" },
  );
  try {
    const calls: string[] = [];
    await callAgent("review", h.deps({ tools: [runCommand(calls)] }));
    assert.deepEqual(calls, []);
    assert.match(toolMessages(h.upstream.requests[1]).join("\n"), /invalid arguments for run_command/);
  } finally {
    await h.close();
  }
});

test("past the step cap the request goes out with no tools", async () => {
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "run_command", args: { command: "one" } } : { kind: "text", text: "DONE" },
  );
  try {
    const calls: string[] = [];
    const result = await callAgent("review", h.deps({ tools: [runCommand(calls)], stepCap: 1 }));
    assert.equal(result.text, "DONE");
    assert.deepEqual(calls, ["one"]);
    assert.deepEqual(h.upstream.requests[1]?.tools ?? [], []);
  } finally {
    await h.close();
  }
});

test("a permanent 402 fails on the first attempt with its status and body", async () => {
  const body = JSON.stringify({ error: { message: "credits", limit_source: "openrouter_credits" } });
  const h = await harness(() => ({ kind: "status", status: 402, body }));
  try {
    await assert.rejects(callAgent("review", h.deps({ retryWindowMs: 60_000, sleep: async () => undefined })), (err: Error & { statusCode?: number; errorBody?: string }) => {
      assert.equal(err.statusCode, 402);
      assert.match(String(err.errorBody), /openrouter_credits/);
      return true;
    });
  } finally {
    await h.close();
  }
});

test("a transient 402 is retried inside the window", async () => {
  const body = JSON.stringify({ error: { message: "busy", limit_source: "openrouter_in_flight_budget" } });
  const h = await harness((_b, i) => (i < 2 ? { kind: "status", status: 402, body } : { kind: "text", text: "DONE" }));
  try {
    const sleeps: number[] = [];
    const result = await callAgent(
      "review",
      h.deps({ retryWindowMs: 60_000, sleep: async (ms) => void sleeps.push(ms) }),
    );
    assert.equal(result.text, "DONE");
    assert.ok(sleeps.length >= 1, "a transient 402 must back off before retrying");
  } finally {
    await h.close();
  }
});

test("a call that outlives its timeout is aborted and throws a timeout", async () => {
  const h = await harness(() => ({ kind: "hang" }));
  try {
    const started = Date.now();
    await assert.rejects(callAgent("review", h.deps({ timeoutMs: 400 })), (err: Error) => {
      assert.equal(err.name, "TimeoutError");
      return true;
    });
    assert.ok(Date.now() - started < 10_000, "the timeout must bound the call");
  } finally {
    await h.close();
  }
});

test("an empty final answer is an error, not a success", async () => {
  const h = await harness(() => ({ kind: "empty" }));
  try {
    await assert.rejects(callAgent("review", h.deps()), /returned no assistant text/);
  } finally {
    await h.close();
  }
});

test("a session that ends without text carries its spend on the error", async () => {
  // The expert dispatch records a failed lens's cost row from this
  // stamp: a session that ran out of steps or died thinking still
  // burned real tokens, and the run's cost tables must include them.
  const h = await harness((_b, i) =>
    i === 0
      ? { kind: "tool", name: "run_command", args: { command: "echo hi" } }
      : { kind: "empty" },
  );
  try {
    await assert.rejects(
      () => callAgent("review", h.deps({ tools: [runCommand([])], stepCap: 5 })),
      (err: Error & { usage?: { prompt_tokens?: number; completion_tokens?: number }; stepCount?: number; model?: string }) => {
        assert.match(err.message, /no assistant text/);
        assert.equal(err.usage?.prompt_tokens, 11);
        assert.equal(err.usage?.completion_tokens, 3);
        assert.equal(err.stepCount, 2);
        assert.equal(err.model, "openrouter/auto");
        return true;
      },
    );
  } finally {
    await h.close();
  }
});

test("a provider error carries what the session spent before it", async () => {
  const body = JSON.stringify({ error: { message: "credits", limit_source: "openrouter_credits" } });
  const h = await harness((_b, i) =>
    i === 0
      ? { kind: "tool", name: "run_command", args: { command: "echo hi" } }
      : { kind: "status", status: 402, body },
  );
  try {
    await assert.rejects(
      () => callAgent("review", h.deps({ tools: [runCommand([])] })),
      (err: Error & { statusCode?: number; usage?: { prompt_tokens?: number }; stepCount?: number }) => {
        assert.equal(err.statusCode, 402);
        assert.equal(err.usage?.prompt_tokens, 11);
        assert.ok((err.stepCount ?? 0) >= 1);
        return true;
      },
    );
  } finally {
    await h.close();
  }
});

test("the final turn carries a notice that the answer is due", async () => {
  // The step cap removes the tools to force the final answer, and
  // the notice is what turns that into an answer: a reasoning model
  // that spends the last turn thinking ends the session with no
  // text, and the run reports an empty answer instead of a review.
  const h = await harness((_b, i) =>
    i === 0
      ? { kind: "tool", name: "run_command", args: { command: "echo hi" } }
      : { kind: "empty" },
  );
  try {
    await assert.rejects(
      () => callAgent("review", h.deps({ tools: [runCommand([])], stepCap: 1 })),
      /ran out of steps \(cap 1\)/,
    );
    const last = h.upstream.requests.at(-1);
    const systems = (last?.messages ?? [])
      .filter((m) => m.role === "system")
      .map((m) => String(m.content));
    assert.ok(
      systems.some((s) => /final turn/.test(s)),
      `the final request must carry the notice, got ${JSON.stringify(systems)}`,
    );
    // The turn before the cap still has its tools.
    const first = h.upstream.requests[0];
    assert.equal(
      ((first?.tools ?? []).map((t) => t.function.name) ?? []).includes("run_command"),
      true,
      "the tool-bearing turn keeps its tools",
    );
  } finally {
    await h.close();
  }
});

test("an unknown model fails closed before any request", async () => {
  const h = await harness(() => ({ kind: "text", text: "unreachable" }));
  try {
    await assert.rejects(callAgent("review", h.deps({ model: "no/such-model" })), /model unavailable: openrouter\/no\/such-model/);
    assert.equal(h.upstream.requests.length, 0);
  } finally {
    await h.close();
  }
});

test("the token budget grants the final no-tools turn", async () => {
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "run_command", args: { command: "one" } } : { kind: "text", text: "DONE" },
  );
  try {
    const calls: string[] = [];
    const result = await callAgent("review", h.deps({ tools: [runCommand(calls)], maxTokensUsed: 5 }));
    assert.equal(result.text, "DONE");
    assert.deepEqual(calls, ["one"]);
    assert.deepEqual(h.upstream.requests[1]?.tools ?? [], [], "over budget, the next request carries no tools");
  } finally {
    await h.close();
  }
});

test("a budget-forced final turn that ends empty names the budget, not the provider", async () => {
  // The budget watchdog forces the same tool-less final turn the step
  // cap does, but far below the cap. When the model spends that turn
  // thinking, the empty answer is the budget's doing, so the error
  // has to say so: the generic wording reads like a provider fault
  // and sends the reader looking in the wrong place.
  const h = await harness((_b, i) =>
    i === 0 ? { kind: "tool", name: "run_command", args: { command: "one" } } : { kind: "empty" },
  );
  try {
    await assert.rejects(
      () => callAgent("review", h.deps({ tools: [runCommand([])], stepCap: 10, maxTokensUsed: 5 })),
      /budget cap and returned no assistant text/,
    );
  } finally {
    await h.close();
  }
});
