// #1004: replay a recorded review attempt without provider traffic.
//
// The recording half (#1003) writes two ledgers and their artifact
// bodies:
//
//   run_model_calls — one row per callModel request/response pair;
//   run_tool_calls  — one row per recorded tool invocation.
//
// Replay consumes those rows and their artifact bodies. A model call is
// matched by a canonical hash of the request artifact's model, prompt
// value (including its embedded system prompt), and temperature; a tool
// call is matched by a canonical hash of its args, scoped by tool name.
// A hit returns the recorded response/output. A miss
// — an unrecorded request, a ledger row whose bytes are missing, or an
// artifact whose digest does not match the ledger — throws ReplayMissError.
//
// There is no live fallback. The replay runtime never constructs the
// provider host and never executes a recorded tool: callModel checks
// `deps.replay` before it resolves the engine, and the tool executors
// check it before they touch the process/filesystem. A caller that wants
// a live call must not enable replay.
//
// What is intentionally out of scope: the Decisions API is not part of
// the model/tool ledgers, so a replay caller disables it rather than
// letting it reach the network. Every model-facing tool call is looked
// up in the tool ledger, including read_file and git_diff; no executor
// falls through to a live filesystem or subprocess call.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { canonicalJson } from "./canonical.ts";
import type { CallResult, UsageLike } from "../types.ts";

/** One row from the receiver's model-call ledger. */
export type ReplayModelCall = {
  call_id: string;
  stage: string;
  scope?: string;
  model?: string;
  request_filename: string;
  response_filename: string;
  request_sha256: string;
  response_sha256: string;
  request_missing?: boolean;
  response_missing?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
};

/** One row from the receiver's tool-call ledger. */
export type ReplayToolCall = {
  call_id: string;
  stage: string;
  scope?: string;
  tool: string;
  output_filename: string;
  args_sha256: string;
  output_sha256: string;
  missing_bytes?: boolean;
  exit_code?: number;
};

/** A parsed prompt artifact (#1003's `recordPromptResponse` shape). */
type PromptArtifact = {
  stage?: string;
  token_usage?: UsageLike;
  model?: string;
  temperature?: number;
  system?: string;
  prompt?: unknown;
};

/** A parsed response artifact (#1003's `recordPromptResponse` shape). */
type ResponseArtifact = {
  stage?: string;
  token_usage?: UsageLike;
  model?: string;
  temperature?: number;
  response?: {
    text?: unknown;
    id?: unknown;
    reasoning?: unknown;
  };
};

/** A parsed tool-invocation artifact (#1003's `recordToolInvocation` shape). */
type ToolArtifact = {
  tool?: unknown;
  args?: unknown;
  exit_code?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  stdout_truncated?: unknown;
  stderr_truncated?: unknown;
};

export type ReplayModelRequest = {
  model: string;
  prompt: string;
  system?: string;
  temperature?: number;
  stage?: string;
};

export type ReplayReport = {
  recorded_model_calls: number;
  recorded_tool_calls: number;
  model_hits: number;
  model_misses: number;
  tool_hits: number;
  tool_misses: number;
  /** Decisions API requests are not captured by #1003; any attempt fails closed. */
  decision_misses: number;
  /** Recorded rows that cannot be served (missing bytes or bad digest). */
  model_unavailable: number;
  tool_unavailable: number;
  /** Recorded rows a replay did not consume; a control-flow change. */
  unused_model_calls: string[];
  unused_tool_calls: string[];
};

/** A replay lookup found nothing, or found bytes it cannot trust. */
export class ReplayMissError extends Error {
  readonly kind: "model" | "tool" | "decision";
  readonly reason: string;
  readonly key: string;
  readonly stage: string | null;
  readonly tool: string | null;

  constructor(input: {
    kind: "model" | "tool" | "decision";
    reason: string;
    key: string;
    stage?: string | null;
    tool?: string | null;
  }) {
    super(`replay ${input.kind} miss: ${input.reason}`);
    this.name = "ReplayMissError";
    this.kind = input.kind;
    this.reason = input.reason;
    this.key = input.key;
    this.stage = input.stage ?? null;
    this.tool = input.tool ?? null;
  }
}

export interface ReplayRuntime {
  /** Serve one model call from the recording, or throw ReplayMissError. */
  model(request: ReplayModelRequest): Promise<CallResult>;
  /** Serve one recorded tool invocation, or throw ReplayMissError. */
  tool<T = unknown>(tool: string, args: unknown): Promise<T>;
  /** Refuse an unrecorded Decisions API call; there is no live fallback. */
  decision(input: unknown): Promise<never>;
  /** The counters and unused-row audit for the replay. */
  report(): ReplayReport;
}

/**
 * canonicalModelRequestHash is the replay key for one model request. It
 * covers every request value the recording stored: the model, the system
 * prompt, the user prompt (or the {system,user} object the recorder
 * stored), and a numeric temperature. Object keys are sorted by
 * canonicalJson, so two equivalent requests hash the same.
 */
export function canonicalModelRequestHash(request: {
  model?: string | null;
  /** The exact prompt value written in the #1003 request artifact. */
  prompt: unknown;
  temperature?: number | null;
}): string {
  // #1003 stores a system prompt inside `prompt` as {system, user}; it
  // does not serialize a separate system field. Hash the persisted
  // request shape exactly, rather than hashing the caller's argument
  // shape, or every system-prompt call would miss replay.
  return sha256Hex(
    canonicalJson({
      model: request.model ?? null,
      prompt: request.prompt,
      ...(typeof request.temperature === "number" ? { temperature: request.temperature } : {}),
    }),
  );
}

/**
 * canonicalToolInputHash is the ledger's args_sha256: the SHA-256 of the
 * canonical JSON args, exactly as #1003's tool ledger computed it.
 */
export function canonicalToolInputHash(args: unknown): string {
  return sha256Hex(canonicalJson(args));
}

type ModelEntry = {
  ledger: ReplayModelCall;
  key: string;
  /** Prompt/system/temperature key, used when a fallback model served the call. */
  promptKey: string;
  text?: string;
  usage?: UsageLike;
  model?: string;
  requestId?: string;
  reasoning?: string[];
  unavailable?: string;
  used: number;
};

type ToolEntry = {
  ledger: ReplayToolCall;
  key: string;
  unavailable?: string;
  used: number;
  output?: { args: unknown; value: unknown; error: string | null };
};

export type ReplayRecording = {
  dir: string;
  modelEntries: ModelEntry[];
  toolEntries: ToolEntry[];
};

function sha256Hex(bytes: Uint8Array | string): string {
  const input = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return createHash("sha256").update(input).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readLedgerFile<T>(dir: string, base: string): Promise<T[]> {
  const jsonl = path.join(dir, `${base}.jsonl`);
  const json = path.join(dir, `${base}.json`);
  return (async () => {
    try {
      const body = await fs.readFile(jsonl, "utf8");
      return body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as T);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    try {
      const parsed = JSON.parse(await fs.readFile(json, "utf8")) as unknown;
      if (!Array.isArray(parsed)) throw new Error(`${json} is not a JSON array`);
      return parsed as T[];
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
  })();
}

function isMissing(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { code?: string }).code === "ENOENT");
}

/**
 * safeArtifactPath resolves a ledger filename under the recording's
 * artifact directory. A ledger is trusted input, but a path escape would
 * let a recording read arbitrary files, so the resolved path must stay
 * inside the directory.
 */
function safeArtifactPath(dir: string, filename: string): string {
  const root = path.resolve(dir, "artifacts");
  const resolved = path.resolve(root, filename);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`replay: artifact path escapes the recording: ${filename}`);
  }
  return resolved;
}

async function readArtifactBytes(dir: string, filename: string): Promise<Uint8Array | null> {
  const candidates = [safeArtifactPath(dir, filename), path.resolve(dir, filename)];
  const root = path.resolve(dir);
  for (const candidate of candidates) {
    if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) continue;
    try {
      return await fs.readFile(candidate);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return null;
}

function parseArtifact<T>(bytes: Uint8Array, filename: string): T {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch (err) {
    throw new Error(
      `replay: ${filename} is not JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function responseFromArtifact(artifact: ResponseArtifact): {
  text: string;
  usage?: UsageLike;
  model?: string;
  requestId?: string;
  reasoning?: string[];
} | null {
  const response = artifact.response;
  if (!isRecord(response) || typeof response.text !== "string") return null;
  const reasoning = Array.isArray(response.reasoning)
    ? response.reasoning.filter((part): part is string => typeof part === "string")
    : undefined;
  return {
    text: response.text,
    ...(artifact.token_usage && typeof artifact.token_usage === "object"
      ? { usage: artifact.token_usage }
      : {}),
    ...(typeof artifact.model === "string" && artifact.model !== ""
      ? { model: artifact.model }
      : {}),
    ...(typeof response.id === "string" ? { requestId: response.id } : {}),
    ...(reasoning && reasoning.length > 0 ? { reasoning } : {}),
  };
}

/**
 * loadReplayRecording reads a recording directory:
 *
 *   model-calls.jsonl (or .json)   the model-call ledger rows
 *   tool-calls.jsonl  (or .json)   the tool-call ledger rows
 *   artifacts/<filename>           the artifact bodies the rows name
 *
 * Model request/response bodies are loaded and digested up front, so a
 * corrupt recording is reported before a stage starts. Tool output bodies
 * load on first use. The reader never executes anything.
 */
export async function loadReplayRecording(dir: string): Promise<ReplayRecording> {
  const [modelCalls, toolCalls] = await Promise.all([
    readLedgerFile<ReplayModelCall>(dir, "model-calls"),
    readLedgerFile<ReplayToolCall>(dir, "tool-calls"),
  ]);

  const modelEntries: ModelEntry[] = [];
  for (const ledger of modelCalls) {
    if (!ledger || typeof ledger !== "object") continue;
    if (ledger.request_missing || ledger.response_missing) {
      modelEntries.push({
        ledger,
        key: "",
        promptKey: "",
        unavailable: ledger.request_missing
          ? "the recorded request bytes are missing"
          : "the recorded response bytes are missing",
        used: 0,
      });
      continue;
    }
    const requestBytes = await readArtifactBytes(dir, ledger.request_filename);
    const responseBytes = await readArtifactBytes(dir, ledger.response_filename);
    if (!requestBytes || !responseBytes) {
      modelEntries.push({
        ledger,
        key: "",
        promptKey: "",
        unavailable: !requestBytes
          ? `the recorded request artifact ${ledger.request_filename} is absent`
          : `the recorded response artifact ${ledger.response_filename} is absent`,
        used: 0,
      });
      continue;
    }
    if (sha256Hex(requestBytes) !== ledger.request_sha256) {
      modelEntries.push({
        ledger,
        key: "",
        promptKey: "",
        unavailable: `the recorded request artifact ${ledger.request_filename} does not match request_sha256`,
        used: 0,
      });
      continue;
    }
    if (sha256Hex(responseBytes) !== ledger.response_sha256) {
      modelEntries.push({
        ledger,
        key: "",
        promptKey: "",
        unavailable: `the recorded response artifact ${ledger.response_filename} does not match response_sha256`,
        used: 0,
      });
      continue;
    }
    const request = parseArtifact<PromptArtifact>(requestBytes, ledger.request_filename);
    const responseArtifact = parseArtifact<ResponseArtifact>(responseBytes, ledger.response_filename);
    const response = responseFromArtifact(responseArtifact);
    if (!response) {
      modelEntries.push({
        ledger,
        key: "",
        promptKey: "",
        unavailable: `the recorded response artifact ${ledger.response_filename} carries no assistant text`,
        used: 0,
      });
      continue;
    }
    const key = canonicalModelRequestHash({
      model: request.model ?? ledger.model ?? null,
      prompt: request.prompt,
      temperature: request.temperature,
    });
    const promptKey = canonicalModelRequestHash({
      model: null,
      prompt: request.prompt,
      temperature: request.temperature,
    });
    modelEntries.push({
      ledger,
      key,
      promptKey,
      text: response.text,
      ...(response.usage ?? request.token_usage
        ? { usage: response.usage ?? request.token_usage }
        : {}),
      ...(response.model ?? ledger.model ? { model: response.model ?? ledger.model } : {}),
      ...(response.requestId ? { requestId: response.requestId } : {}),
      ...(response.reasoning ? { reasoning: response.reasoning } : {}),
      used: 0,
    });
  }

  const toolEntries: ToolEntry[] = toolCalls
    .filter((ledger) => ledger && typeof ledger === "object")
    .map((ledger) => ({
      ledger,
      key: toolEntryKey(ledger.tool, ledger.args_sha256),
      ...(ledger.missing_bytes
        ? { unavailable: "the recorded output bytes are missing" }
        : {}),
      used: 0,
    }));

  return { dir, modelEntries, toolEntries };
}

function toolEntryKey(tool: string, argsSha256: string): string {
  return `${tool}\u0000${argsSha256}`;
}

function replayToolOutput(
  artifact: ToolArtifact,
  ledger: ReplayToolCall,
): { args: unknown; value: unknown; error: string | null } | null {
  if (!isRecord(artifact)) return null;
  if (typeof artifact.stdout !== "string") return null;
  if (typeof artifact.exit_code !== "number" || !Number.isInteger(artifact.exit_code)) return null;
  const outputText = artifact.stdout;
  let value: unknown = outputText;
  if (outputText !== "") {
    try {
      value = JSON.parse(outputText) as unknown;
    } catch {
      // String-valued tool results are stored as their exact text.
    }
  }
  const failedWithoutResult = outputText === "" && artifact.exit_code !== 0;
  return {
    args: artifact.args,
    value,
    error: failedWithoutResult
      ? (typeof artifact.stderr === "string" && artifact.stderr !== ""
          ? artifact.stderr
          : `recorded ${ledger.tool} tool call failed with exit code ${artifact.exit_code}`)
      : null,
  };
}

/**
 * createReplayRuntime turns a loaded recording into the runtime the call
 * paths consume. Duplicate request hashes are served in recording order:
 * two identical calls in the recorded run get their two recorded
 * responses; a third call to the same request is a miss, not a repeat of
 * the last answer.
 */
export function createReplayRuntime(recording: ReplayRecording): ReplayRuntime {
  const modelByKey = new Map<string, ModelEntry[]>();
  const modelByPromptKey = new Map<string, ModelEntry[]>();
  const unavailableModels: ModelEntry[] = [];
  for (const entry of recording.modelEntries) {
    if (entry.unavailable || entry.key === "") {
      unavailableModels.push(entry);
      continue;
    }
    const bucket = modelByKey.get(entry.key);
    if (bucket) bucket.push(entry);
    else modelByKey.set(entry.key, [entry]);
    const promptBucket = modelByPromptKey.get(entry.promptKey);
    if (promptBucket) promptBucket.push(entry);
    else modelByPromptKey.set(entry.promptKey, [entry]);
  }

  const toolByKey = new Map<string, ToolEntry[]>();
  const unavailableTools: ToolEntry[] = [];
  for (const entry of recording.toolEntries) {
    if (entry.unavailable) {
      unavailableTools.push(entry);
      continue;
    }
    const bucket = toolByKey.get(entry.key);
    if (bucket) bucket.push(entry);
    else toolByKey.set(entry.key, [entry]);
  }
  const modelCursor = new Map<string, number>();
  const modelPromptCursor = new Map<string, number>();
  const toolCursor = new Map<string, number>();

  const report: ReplayReport = {
    recorded_model_calls: recording.modelEntries.length,
    recorded_tool_calls: recording.toolEntries.length,
    model_hits: 0,
    model_misses: 0,
    tool_hits: 0,
    tool_misses: 0,
    decision_misses: 0,
    model_unavailable: unavailableModels.length,
    tool_unavailable: unavailableTools.length,
    unused_model_calls: [],
    unused_tool_calls: [],
  };

  return {
    async model(request) {
      const prompt = request.system
        ? { system: request.system, user: request.prompt }
        : request.prompt;
      const key = canonicalModelRequestHash({
        model: request.model,
        prompt,
        temperature: request.temperature,
      });
      const promptKey = canonicalModelRequestHash({
        model: null,
        prompt,
        temperature: request.temperature,
      });
      // An exact model match wins. If the recorder stored the model that
      // actually served a fallback call, the request model differs; the
      // prompt/system/temperature bucket still identifies the call.
      const exactBucket = modelByKey.get(key);
      let exactIndex = modelCursor.get(key) ?? 0;
      let entry: ModelEntry | undefined = exactBucket?.[exactIndex];
      while (entry?.used) {
        exactIndex += 1;
        entry = exactBucket?.[exactIndex];
      }
      if (entry) {
        modelCursor.set(key, exactIndex + 1);
      } else {
        const promptBucket = modelByPromptKey.get(promptKey);
        let promptIndex = modelPromptCursor.get(promptKey) ?? 0;
        while (promptBucket?.[promptIndex]?.used) promptIndex += 1;
        entry = promptBucket?.[promptIndex];
        if (entry) modelPromptCursor.set(promptKey, promptIndex + 1);
      }
      if (!entry) {
        report.model_misses += 1;
        const unavailable = unavailableModels.find((candidate) => candidate.used === 0);
        const reason = `no recorded response for request hash ${key}` +
          (unavailable?.unavailable ? `; ${unavailable.unavailable}` : "");
        throw new ReplayMissError({
          kind: "model",
          reason,
          key,
          stage: request.stage ?? null,
        });
      }
      entry.used += 1;
      report.model_hits += 1;
      return {
        text: entry.text ?? "",
        usage: entry.usage ?? {},
        model: entry.model ?? request.model,
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
        ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
        durationMs: 0,
        stepCount: 1,
      } as CallResult;
    },

    async tool<T = unknown>(tool: string, args: unknown): Promise<T> {
      const argsHash = canonicalToolInputHash(args);
      const key = toolEntryKey(tool, argsHash);
      const bucket = toolByKey.get(key);
      const index = toolCursor.get(key) ?? 0;
      const entry = bucket?.[index];
      if (entry) toolCursor.set(key, index + 1);
      if (!entry) {
        report.tool_misses += 1;
        const unavailable = unavailableTools.find(
          (candidate) => candidate.used === 0 && candidate.ledger.tool === tool,
        );
        const reason = `no recorded output for tool ${tool} (args hash ${argsHash})` +
          (unavailable?.unavailable ? `; ${unavailable.unavailable}` : "");
        throw new ReplayMissError({
          kind: "tool",
          reason,
          key,
          tool,
        });
      }
      entry.used += 1;
      if (entry.output === undefined) {
        let bytes: Uint8Array | null;
        try {
          bytes = await readArtifactBytes(recording.dir, entry.ledger.output_filename);
        } catch (err) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} could not be read: ${err instanceof Error ? err.message : String(err)}`,
            key,
            tool,
          });
        }
        if (!bytes) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} is absent`,
            key,
            tool,
          });
        }
        if (sha256Hex(bytes) !== entry.ledger.output_sha256) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} does not match output_sha256`,
            key,
            tool,
          });
        }
        let artifact: ToolArtifact;
        try {
          artifact = parseArtifact<ToolArtifact>(bytes, entry.ledger.output_filename);
        } catch (err) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} is not usable JSON: ${err instanceof Error ? err.message : String(err)}`,
            key,
            tool,
          });
        }
        const output = replayToolOutput(artifact, entry.ledger);
        if (!output) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} carries no usable output`,
            key,
            tool,
          });
        }
        if (canonicalToolInputHash(output.args) !== argsHash) {
          report.tool_misses += 1;
          throw new ReplayMissError({
            kind: "tool",
            reason: `the recorded output artifact ${entry.ledger.output_filename} does not match the requested args`,
            key,
            tool,
          });
        }
        entry.output = output;
      }
      const output = entry.output;
      if (!output) {
        report.tool_misses += 1;
        throw new ReplayMissError({
          kind: "tool",
          reason: `the recorded output artifact ${entry.ledger.output_filename} carries no usable output`,
          key,
          tool,
        });
      }
      report.tool_hits += 1;
      if (output.error) throw new Error(output.error);
      return output.value as T;
    },

    async decision(input) {
      report.decision_misses += 1;
      const fingerprint = sha256Hex(canonicalJson(input));
      throw new ReplayMissError({
        kind: "decision",
        reason: `the Decisions API is not recorded by #1003 (request hash ${fingerprint})`,
        key: fingerprint,
      });
    },

    report() {
      report.unused_model_calls = recording.modelEntries
        .filter((entry) => entry.used === 0)
        .map((entry) => entry.ledger.call_id);
      report.unused_tool_calls = recording.toolEntries
        .filter((entry) => entry.used === 0)
        .map((entry) => entry.ledger.call_id);
      return { ...report, unused_model_calls: [...report.unused_model_calls], unused_tool_calls: [...report.unused_tool_calls] };
    },
  };
}

/** Load and wrap a recording in one call. */
export async function openReplayRuntime(dir: string): Promise<ReplayRuntime> {
  return createReplayRuntime(await loadReplayRecording(dir));
}