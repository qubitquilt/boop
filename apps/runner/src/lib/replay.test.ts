// #1004: the replay contract.
//
// The tests build a real recording directory (the same ledger + artifact
// shapes #1003 writes), then drive the replay runtime through callModel
// and the tool surface. They prove three things:
//
//   1. a recorded request returns the recorded response/indexed output;
//   2. an unrecorded request, missing bytes, or a digest mismatch throws
//      ReplayMissError instead of reaching a provider or a shell;
//   3. replay serves duplicate request hashes in recording order.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canonicalModelRequestHash,
  canonicalToolInputHash,
  createReplayRuntime,
  loadReplayRecording,
  openReplayRuntime,
  ReplayMissError,
  type ReplayModelCall,
  type ReplayToolCall,
} from "./replay.ts";
import { callModel } from "./llm/call.ts";
import { buildAgentTools } from "./tools.ts";
import { buildReflectionTools } from "./learnings_tools.ts";
import { callDecisions } from "./decisions/client.ts";
import type { CallDeps, Deps } from "../types.ts";

const encoder = new TextEncoder();

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type Artifact = { filename: string; sha256: string; bytes: Uint8Array };

async function writeArtifact(
  dir: string,
  filename: string,
  value: unknown,
): Promise<Artifact> {
  const bytes = encoder.encode(JSON.stringify(value));
  await fs.mkdir(path.join(dir, "artifacts"), { recursive: true });
  await fs.writeFile(path.join(dir, "artifacts", filename), bytes);
  return { filename, sha256: sha256(bytes), bytes };
}

async function makeRecordingDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "boop-replay-test-"));
}

async function writeModelLedger(
  dir: string,
  rows: ReplayModelCall[],
): Promise<void> {
  await fs.writeFile(
    path.join(dir, "model-calls.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
}

async function writeToolLedger(
  dir: string,
  rows: ReplayToolCall[],
): Promise<void> {
  await fs.writeFile(
    path.join(dir, "tool-calls.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
}

async function addModelCall(
  dir: string,
  input: {
    callId: string;
    model?: string;
    stage?: string;
    prompt: string;
    system?: string;
    temperature?: number;
    text: string;
    requestId?: string;
    usage?: Record<string, number>;
    requestMissing?: boolean;
    responseMissing?: boolean;
    breakResponseDigest?: boolean;
  },
): Promise<ReplayModelCall> {
  const model = input.model ?? "test-model";
  const stage = input.stage ?? "narrate";
  const promptArtifact = await writeArtifact(dir, `${input.callId}-prompt.json`, {
    stage,
    model,
    ...(typeof input.temperature === "number" ? { temperature: input.temperature } : {}),
    prompt: input.system
      ? { system: input.system, user: input.prompt }
      : input.prompt,
    token_usage: input.usage ?? { prompt_tokens: 5, completion_tokens: 7, cost: 0.1 },
  });
  const responseArtifact = await writeArtifact(dir, `${input.callId}-response.json`, {
    stage,
    model,
    token_usage: input.usage ?? { prompt_tokens: 5, completion_tokens: 7, cost: 0.1 },
    response: {
      text: input.text,
      ...(input.requestId ? { id: input.requestId } : {}),
    },
  });
  return {
    call_id: input.callId,
    stage,
    model,
    request_filename: promptArtifact.filename,
    response_filename: responseArtifact.filename,
    request_sha256: promptArtifact.sha256,
    response_sha256: input.breakResponseDigest ? "0".repeat(64) : responseArtifact.sha256,
    request_missing: input.requestMissing === true,
    response_missing: input.responseMissing === true,
  };
}

async function addToolCall(
  dir: string,
  input: {
    callId: string;
    tool: string;
    args: unknown;
    stdout: string;
    stderr?: string;
    exitCode?: number;
    missing?: boolean;
    breakDigest?: boolean;
  },
): Promise<ReplayToolCall> {
  const output = await writeArtifact(dir, `${input.callId}.json`, {
    tool: input.tool,
    args: input.args,
    exit_code: input.exitCode ?? 0,
    stdout: input.stdout,
    stderr: input.stderr ?? "",
    stdout_truncated: false,
    stderr_truncated: false,
  });
  return {
    call_id: input.callId,
    stage: "dispatch",
    tool: input.tool,
    output_filename: output.filename,
    args_sha256: canonicalToolInputHash(input.args),
    output_sha256: input.breakDigest ? "0".repeat(64) : output.sha256,
    missing_bytes: input.missing === true,
    exit_code: input.exitCode ?? 0,
  };
}

function callDeps(replay: Awaited<ReturnType<typeof openReplayRuntime>>): CallDeps {
  return {
    model: "test-model",
    // A provider that cannot build a live engine: replay must return
    // before resolveProvider is reached.
    env: { BOOP_LLM_PROVIDER: "custom" },
    replay,
    log: () => {},
    errlog: () => {},
  };
}

function toolDeps(
  replay: Awaited<ReturnType<typeof openReplayRuntime>>,
  execFile: (...args: unknown[]) => Promise<unknown>,
): Deps {
  return {
    replay,
    paths: { repoDir: "/repo", configSrc: "/config", netrc: "", gitconfig: "" },
    execFile: execFile as never,
    fs: {
      readFile: async () => "",
      writeFile: async () => {},
      mkdir: async () => {},
      rm: async () => {},
      stat: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      readdir: async () => [],
    } as never,
  } as Deps;
}

function findTool(tools: unknown[], name: string): { execute: (input: unknown) => unknown } {
  const found = tools.find(
    (entry) =>
      Boolean(entry) &&
      typeof entry === "object" &&
      (entry as { function?: { name?: string } }).function?.name === name,
  ) as { function?: { execute?: (input: unknown) => unknown } } | undefined;
  const execute = found?.function?.execute;
  if (!execute) throw new Error(`tool ${name} not found`);
  return { execute };
}

test("canonical model request hash sorts keys and covers the request shape", () => {
  const base = canonicalModelRequestHash({ model: "m", prompt: "hello" });
  assert.equal(
    canonicalModelRequestHash({ prompt: "hello", model: "m" }),
    base,
    "key order must not change the digest",
  );
  assert.notEqual(canonicalModelRequestHash({ model: "other", prompt: "hello" }), base);
  assert.notEqual(canonicalModelRequestHash({ model: "m", prompt: "hello!" }), base);
  assert.notEqual(
    canonicalModelRequestHash({ model: "m", prompt: { system: "sys", user: "hello" } }),
    base,
  );
  assert.notEqual(
    canonicalModelRequestHash({ model: "m", prompt: "hello", temperature: 0.2 }),
    base,
  );
});

test("replays a recorded model call and reports the hit", async () => {
  const dir = await makeRecordingDir();
  try {
    const row = await addModelCall(dir, {
      callId: "narrate-1",
      prompt: "hello",
      system: "be terse",
      temperature: 0.2,
      text: "recorded answer",
      requestId: "req-1",
    });
    await writeModelLedger(dir, [row]);

    const replay = await openReplayRuntime(dir);
    const result = await callModel("hello", {
      ...callDeps(replay),
      system: "be terse",
      temperature: 0.2,
    });

    assert.equal(result.text, "recorded answer");
    assert.equal(result.requestId, "req-1");
    assert.equal(result.model, "test-model");
    assert.equal(result.usage.prompt_tokens, 5);
    assert.equal(result.stepCount, 1);
    const report = replay.report();
    assert.equal(report.model_hits, 1);
    assert.equal(report.model_misses, 0);
    assert.deepEqual(report.unused_model_calls, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a fallback-served recording replays against the requested model", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, {
        callId: "fallback-1",
        model: "fallback-model",
        prompt: "hello",
        text: "served by fallback",
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    const result = await callModel("hello", {
      ...callDeps(replay),
      model: "requested-model",
    });
    assert.equal(result.text, "served by fallback");
    assert.equal(replay.report().model_hits, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an unrecorded model request fails closed with ReplayMissError", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, { callId: "narrate-1", prompt: "recorded", text: "answer" }),
    ]);
    const replay = await openReplayRuntime(dir);
    await assert.rejects(
      () => callModel("not recorded", callDeps(replay)),
      (err: unknown) =>
        err instanceof ReplayMissError &&
        err.kind === "model" &&
        /no recorded response/.test(err.message),
    );
    const report = replay.report();
    assert.equal(report.model_misses, 1);
    assert.equal(report.model_hits, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a missing response half is explicit and fails the lookup", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, {
        callId: "narrate-1",
        prompt: "hello",
        text: "answer",
        responseMissing: true,
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    await assert.rejects(
      () => callModel("hello", callDeps(replay)),
      (err: unknown) =>
        err instanceof ReplayMissError && /missing/.test(err.message),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a response digest mismatch is not served", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, {
        callId: "narrate-1",
        prompt: "hello",
        text: "answer",
        breakResponseDigest: true,
      }),
    ]);
    const recording = await loadReplayRecording(dir);
    assert.equal(recording.modelEntries[0]?.unavailable?.includes("response_sha256"), true);
    const replay = createReplayRuntime(recording);
    await assert.rejects(
      () => callModel("hello", callDeps(replay)),
      (err: unknown) => err instanceof ReplayMissError && /response_sha256/.test(err.message),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("duplicate request hashes are served in recording order", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, { callId: "expert-1", prompt: "same", text: "first" }),
      await addModelCall(dir, { callId: "expert-2", prompt: "same", text: "second" }),
    ]);
    const replay = await openReplayRuntime(dir);
    assert.equal((await callModel("same", callDeps(replay))).text, "first");
    assert.equal((await callModel("same", callDeps(replay))).text, "second");
    await assert.rejects(() => callModel("same", callDeps(replay)), ReplayMissError);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("replays a recorded tool invocation without running the tool", async () => {
  const dir = await makeRecordingDir();
  try {
    const row = await addToolCall(dir, {
      callId: "tool-1",
      tool: "run_command",
      args: { command: "echo hi" },
      stdout: JSON.stringify({
        exitCode: 0,
        signal: null,
        errorName: null,
        stdout: "hi\n",
        stderr: "",
        stdoutBytes: 3,
        stderrBytes: 0,
      }),
    });
    await writeToolLedger(dir, [row]);

    const replay = await openReplayRuntime(dir);
    let execCalls = 0;
    const deps = toolDeps(replay, async () => {
      execCalls += 1;
      throw new Error("live tool must not run during replay");
    });
    const tools = buildAgentTools(
      { toolsEnabled: true, featureFlags: {} } as never,
      deps,
    );
    const out = (await findTool(tools, "run_command").execute({
      command: "echo hi",
    })) as { stdout: string; exitCode: number; stderr: string };

    assert.equal(out.stdout, "hi\n");
    assert.equal(out.exitCode, 0);
    assert.equal(out.stderr, "");
    assert.equal(execCalls, 0, "the replay must not call execFile");
    assert.equal(replay.report().tool_hits, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("read_file and git_diff replay their recorded outputs without filesystem or git reads", async () => {
  const dir = await makeRecordingDir();
  try {
    const readResult = {
      path: "/repo/src/a.ts",
      content: "export const value = 1;",
      truncated: false,
      totalBytes: 23,
    };
    const diffResult = {
      diff: "diff --git a/src/a.ts b/src/a.ts\\n+export const value = 1;\\n",
      truncated: false,
      totalBytes: 54,
      error: null,
      errorName: null,
    };
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "read-file-1",
        tool: "read_file",
        args: { path: "src/a.ts" },
        stdout: JSON.stringify(readResult),
      }),
      await addToolCall(dir, {
        callId: "git-diff-1",
        tool: "git_diff",
        args: {},
        stdout: JSON.stringify(diffResult),
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    let reads = 0;
    const deps = {
      ...toolDeps(replay, async () => {
        reads += 1;
        throw new Error("live git must not run during replay");
      }),
      fs: {
        readFile: async () => {
          reads += 1;
          throw new Error("live filesystem must not run during replay");
        },
        writeFile: async () => {},
        mkdir: async () => {},
        rm: async () => {},
        stat: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readdir: async () => [],
      } as never,
    } as Deps;
    const tools = buildAgentTools({ toolsEnabled: true, featureFlags: {} } as never, deps);
    assert.deepEqual(
      await findTool(tools, "read_file").execute({ path: "src/a.ts" }),
      readResult,
    );
    assert.deepEqual(await findTool(tools, "git_diff").execute({}), diffResult);
    assert.equal(reads, 0);
    assert.equal(replay.report().tool_hits, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("edit_file and learnings tools replay their results without writing", async () => {
  const dir = await makeRecordingDir();
  try {
    const editArgs = { path: "src/a.ts", content: "export const value = 2;\\n" };
    const editResult = { path: "src/a.ts", bytes: editArgs.content.length, ok: true };
    const readLearningsArgs = { from: 1, to: 2 };
    const readLearningsResult = { lines: ["## Known", "Keep it simple"] };
    const editLearningsArgs = { content: "## Known\\nKeep it simple\\n" };
    const editLearningsResult = { bytes: 25, ok: true };
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "edit-file-1",
        tool: "edit_file",
        args: editArgs,
        stdout: JSON.stringify(editResult),
      }),
      await addToolCall(dir, {
        callId: "read-learnings-1",
        tool: "read_learnings",
        args: readLearningsArgs,
        stdout: JSON.stringify(readLearningsResult),
      }),
      await addToolCall(dir, {
        callId: "edit-learnings-1",
        tool: "edit_learnings",
        args: editLearningsArgs,
        stdout: JSON.stringify(editLearningsResult),
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    let writes = 0;
    const deps = {
      ...toolDeps(replay, async () => {
        throw new Error("unexpected execFile");
      }),
      fs: {
        readFile: async () => {
          throw new Error("unexpected readFile");
        },
        writeFile: async () => {
          writes += 1;
        },
        mkdir: async () => {},
        rm: async () => {},
        stat: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readdir: async () => [],
      } as never,
    } as Deps;
    const fixerTools = buildAgentTools(
      { toolsEnabled: true, featureFlags: {} } as never,
      deps,
      { surface: "fixer" },
    );
    assert.deepEqual(
      await findTool(fixerTools, "edit_file").execute(editArgs),
      editResult,
    );
    const reflectionTools = buildReflectionTools(deps.fs, "/learnings.md", replay);
    assert.deepEqual(
      await findTool(reflectionTools, "read_learnings").execute(readLearningsArgs),
      readLearningsResult,
    );
    assert.deepEqual(
      await findTool(reflectionTools, "edit_learnings").execute(editLearningsArgs),
      editLearningsResult,
    );
    assert.equal(writes, 0);
    assert.equal(replay.report().tool_hits, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an unrecorded Decisions API request fails before fetch", async () => {
  const dir = await makeRecordingDir();
  try {
    const replay = await openReplayRuntime(dir);
    let fetchCalls = 0;
    await assert.rejects(
      () =>
        callDecisions(
          { state: "sample", questions: {} },
          {
            env: { OPENROUTER_API_KEY: "not-a-real-key" },
            fetch: (async () => {
              fetchCalls += 1;
              throw new Error("live provider traffic must not happen in replay");
            }) as never,
            replay,
          },
        ),
      (err: unknown) => err instanceof ReplayMissError && err.kind === "decision",
    );
    assert.equal(fetchCalls, 0);
    assert.equal(replay.report().decision_misses, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a tool input miss fails closed instead of running the command", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "tool-1",
        tool: "run_command",
        args: { command: "echo hi" },
        stdout: "hi\n",
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    let execCalls = 0;
    const deps = toolDeps(replay, async () => {
      execCalls += 1;
      return { stdout: "", stderr: "", exitCode: 0 };
    });
    const tools = buildAgentTools(
      { toolsEnabled: true, featureFlags: {} } as never,
      deps,
    );
    await assert.rejects(
      () =>
        findTool(tools, "run_command").execute({
          command: "echo different",
        }),
      (err: unknown) => err instanceof ReplayMissError && err.kind === "tool",
    );
    assert.equal(execCalls, 0, "a replay miss must never run the live tool");
    assert.equal(replay.report().tool_misses, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a tool output digest mismatch is a miss, not an answer", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "tool-1",
        tool: "run_command",
        args: { command: "echo hi" },
        stdout: "hi\n",
        breakDigest: true,
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    await assert.rejects(
      () => replay.tool("run_command", { command: "echo hi" }),
      (err: unknown) =>
        err instanceof ReplayMissError && /output_sha256/.test(err.message),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("git_log replay normalizes omitted count and patch to the recorder shape", async () => {
  const dir = await makeRecordingDir();
  try {
    const result = {
      path: "src/a.ts",
      exitCode: 0,
      stdout: "abc123 first\n",
      truncated: false,
      error: null,
    };
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "git-log-1",
        tool: "git_log",
        args: { path: "src/a.ts", count: 20, patch: false },
        stdout: JSON.stringify(result),
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    const deps = toolDeps(replay, async () => {
      throw new Error("live git must not run during replay");
    });
    const tools = buildAgentTools(
      { toolsEnabled: true, featureFlags: { code_history: true } } as never,
      deps,
    );
    assert.deepEqual(
      await findTool(tools, "git_log").execute({ path: "src/a.ts" }),
      result,
    );
    assert.equal(replay.report().tool_hits, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a malformed tool artifact counts as a replay miss", async () => {
  const dir = await makeRecordingDir();
  try {
    const row = await addToolCall(dir, {
      callId: "tool-1",
      tool: "run_command",
      args: { command: "echo hi" },
      stdout: JSON.stringify({ exitCode: 0, stdout: "hi\n" }),
    });
    const bad = encoder.encode("{not json");
    await fs.writeFile(path.join(dir, "artifacts", row.output_filename), bad);
    await writeToolLedger(dir, [{ ...row, output_sha256: sha256(bad) }]);
    const replay = await openReplayRuntime(dir);
    await assert.rejects(
      () => replay.tool("run_command", { command: "echo hi" }),
      (err: unknown) =>
        err instanceof ReplayMissError && /not usable JSON/.test(err.message),
    );
    assert.equal(replay.report().tool_misses, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("missing tool bytes are explicit and fail the lookup", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeToolLedger(dir, [
      await addToolCall(dir, {
        callId: "tool-1",
        tool: "run_command",
        args: { command: "echo hi" },
        stdout: "hi\n",
        missing: true,
      }),
    ]);
    const replay = await openReplayRuntime(dir);
    await assert.rejects(
      () => replay.tool("run_command", { command: "echo hi" }),
      (err: unknown) => err instanceof ReplayMissError && /missing/.test(err.message),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("report names recorded rows a replay did not consume", async () => {
  const dir = await makeRecordingDir();
  try {
    await writeModelLedger(dir, [
      await addModelCall(dir, { callId: "used", prompt: "used", text: "answer" }),
      await addModelCall(dir, { callId: "unused", prompt: "unused", text: "answer" }),
    ]);
    const replay = await openReplayRuntime(dir);
    await callModel("used", callDeps(replay));
    const report = replay.report();
    assert.deepEqual(report.unused_model_calls, ["unused"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an artifact path outside the recording is refused", async () => {
  const dir = await makeRecordingDir();
  try {
    const row = await addModelCall(dir, {
      callId: "narrate-1",
      prompt: "hello",
      text: "answer",
    });
    await writeModelLedger(dir, [
      { ...row, request_filename: "../../etc/passwd" },
    ]);
    await assert.rejects(() => loadReplayRecording(dir), /escapes the recording/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});