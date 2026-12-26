// Bridge between the runner's tools and the embedded OpenCode host.
//
// The host registers ONE executor per runner tool name at plugin setup.
// Which tools a given model call may use, and their JSON schemas, are
// per call: session.hook("context") replaces OpenCode's native tool
// set (bash/edit/read/...) with exactly the caller's tools for that
// session. Executors look the session's tool up by sessionID, so
// concurrent expert calls never see each other's surface.
//
// Fail-closed: a name the host did not register is refused at
// `assertRegistered`, and a native tool that survives the hook is
// denied by a policy (see host.ts), so no path reaches shell or edit.

import { z } from "zod";
import type { OpenRouterRequest } from "../llm/routing.ts";
import type { ToolDefinition, ToolWrapper } from "../tool_def.ts";

// Every tool name the runner exposes to a model. Keep in step with
// tools.ts and learnings_tools.ts; assertRegistered enforces it.
export const RUNNER_TOOL_NAMES = [
  "run_command",
  "read_file",
  "git_diff",
  "code_search",
  "git_log",
  "edit_file",
  "read_learnings",
  "edit_learnings",
] as const;

export type SessionSpec = {
  system?: string;
  temperature?: number;
  maxOutputTokens?: number | null;
  reasoningEffort?: string;
  // OpenRouter request options (provider routing and the model
  // fallback chain). Set only when the provider is OpenRouter.
  openRouterRequest?: OpenRouterRequest;
  stepCap: number;
  tools: ReadonlyMap<string, ToolDefinition>;
  // Model requests issued so far for this session. The context hook
  // runs once per request; past stepCap the request goes out with no
  // tools, which is how the final answer is forced (same as the SDK's
  // stepCountIs stop).
  modelCalls: number;
  // Set by the budget watchdog (cost or token cap). Like the SDK's
  // maxCost / maxTokensUsed stops, the next request is the final
  // no-tools turn rather than a hard cut.
  forceFinal?: boolean;
  // Budget guards and the reader that prices the session so far. Read
  // in the context hook, before each request: the persisted usage is
  // authoritative and ordered, so no event-stream race can let a
  // request slip past a cap.
  budget?: { maxCostUsd?: number; maxTokensUsed?: number };
  readUsage?: () => Promise<{ cost: number; tokens: number }>;
  schemas: Map<string, Record<string, unknown>>;
};

// Trips forceFinal once the session has spent past a cap. Runs in the
// context hook, before the request it governs.
export async function refreshBudget(spec: SessionSpec): Promise<void> {
  if (!spec.budget || !spec.readUsage || spec.forceFinal) return;
  const spent = await spec.readUsage();
  const overCost = spec.budget.maxCostUsd !== undefined && spent.cost > spec.budget.maxCostUsd;
  const overTokens = spec.budget.maxTokensUsed !== undefined && spent.tokens > spec.budget.maxTokensUsed;
  if (overCost || overTokens) spec.forceFinal = true;
}

export function assertRegistered(names: Iterable<string>): void {
  const known = new Set<string>(RUNNER_TOOL_NAMES);
  for (const name of names) {
    if (!known.has(name)) {
      throw new Error(`opencode bridge: tool "${name}" is not in RUNNER_TOOL_NAMES`);
    }
  }
}

export function makeSessionSpec(
  wrappers: readonly ToolWrapper[],
  opts: Pick<SessionSpec, "system" | "temperature" | "maxOutputTokens" | "reasoningEffort" | "openRouterRequest" | "stepCap">,
): SessionSpec {
  const tools = new Map<string, ToolDefinition>();
  for (const wrapper of wrappers) {
    tools.set(wrapper.function.name, wrapper.function);
  }
  assertRegistered(tools.keys());
  return { ...opts, tools, modelCalls: 0, schemas: new Map() };
}

// JSON Schema for a tool's input, as the provider expects it. The
// `$schema` marker is dropped: providers reject unknown top-level keys.
export function toolInputSchema(spec: SessionSpec, def: ToolDefinition): Record<string, unknown> {
  const cached = spec.schemas.get(def.name);
  if (cached) return cached;
  const { $schema: _ignored, ...schema } = z.toJSONSchema(def.inputSchema) as Record<string, unknown>;
  spec.schemas.set(def.name, schema);
  return schema;
}

// Minimal structural view of the context-hook event (see
// @opencode/plugin SessionContext). Typed locally so the pure logic
// below does not depend on the plugin's generics.
export type ContextEvent = {
  system: Array<{ type: "text"; text: string }>;
  tools: Record<string, { description: string; input: unknown }>;
  options: Record<string, unknown>;
};

// The notice the final turn carries.
//
// The tools are removed at the step cap — that is how the final
// answer is forced — and the model has to be told, because a
// reasoning model that spends its last turn thinking ends the
// session with no text at all. The run then reports "the model
// returned no assistant text" and the panel contributes nothing:
// three experts, 124 tool calls and 38k reasoning tokens, all of it
// reconnaissance the session never got to spend on an answer.
//
// The notice defers to the caller's requested format because the
// callers differ: the expert wants JSON findings, the narrator a
// review block, the polisher rewrite blocks.
export const FINAL_TURN_NOTICE =
  "This is the final turn: no tools are available and none will be. " +
  "Write your complete answer now, in the requested format, with no further tool calls.";

// The prompt for the one extra answer turn call.ts forces when the
// tool-less final turn above still ends with no text (the model
// spent it thinking, or returned an empty stop). It is a user
// message in the same session, so the model writes from the work
// already done — its tool results are in context — instead of the
// session being thrown away as an empty failure. The ask is
// deliberately partial: findings so far, nothing claimed beyond
// what was verified. Callers still parse the answer in their own
// requested format; this prompt only changes where the answer
// comes from, not its shape.
export const FORCED_FINAL_ANSWER_PROMPT =
  "The tool-using phase is over: no tools are available and none will be. " +
  "Do not call any tools. Summarize the findings you have so far from the work already done, " +
  "in exactly the requested format, and write your complete answer now. " +
  "This answer is partial: report only what you verified so far and do not claim coverage you did not reach.";


export function applySessionSpec(event: ContextEvent, spec: SessionSpec): void {
  // OpenCode's own system prompt and project instructions are dropped
  // for this request: the caller's system text is the whole prompt.
  event.system.length = 0;
  if (spec.system) event.system.push({ type: "text", text: spec.system });

  for (const name of Object.keys(event.tools)) delete event.tools[name];
  if (spec.modelCalls < spec.stepCap && !spec.forceFinal) {
    for (const def of spec.tools.values()) {
      event.tools[def.name] = {
        description: def.description,
        input: toolInputSchema(spec, def),
      };
    }
  } else {
    // The tools are gone, so this request is the last one. Say so:
    // a reasoning model that spends the final turn thinking ends the
    // session with no text at all, and the run then reports an empty
    // answer instead of a review.
    event.system.push({ type: "text", text: FINAL_TURN_NOTICE });
  }
  spec.modelCalls += 1;

  if (typeof spec.temperature === "number") event.options.temperature = spec.temperature;
  if (typeof spec.maxOutputTokens === "number" && spec.maxOutputTokens > 0) {
    event.options.maxTokens = spec.maxOutputTokens;
  }
  if (spec.reasoningEffort) event.options.reasoningEffort = spec.reasoningEffort;
  // Only the two known request keys are written, so routing data can
  // never clobber temperature / maxTokens / reasoningEffort above.
  if (spec.openRouterRequest?.provider) {
    event.options.provider = spec.openRouterRequest.provider;
  }
  if (spec.openRouterRequest?.models && spec.openRouterRequest.models.length > 0) {
    event.options.models = spec.openRouterRequest.models;
  }
}

// --- execution ------------------------------------------------------

// Per-session, per-tool concurrency cap (the SDK's maxConcurrency).
class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // A released slot is handed straight to the next waiter, so a new
    // caller cannot slip in between release and resume.
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

const gates = new WeakMap<SessionSpec, Map<string, Gate>>();

function gateFor(spec: SessionSpec, def: ToolDefinition): Gate | null {
  if (!def.maxConcurrency || def.maxConcurrency < 1) return null;
  let perTool = gates.get(spec);
  if (!perTool) {
    perTool = new Map();
    gates.set(spec, perTool);
  }
  let gate = perTool.get(def.name);
  if (!gate) {
    gate = new Gate(def.maxConcurrency);
    perTool.set(def.name, gate);
  }
  return gate;
}

export type ToolOutcome = { content: string };

// Runs one tool call for a session. The result is always a string the
// model can read; failures come back as `{ "error": ... }` so the
// instrumentation (run_events.ts) classifies them as failed.
export async function dispatchToolCall(
  spec: SessionSpec,
  name: string,
  rawInput: unknown,
): Promise<ToolOutcome> {
  const def = spec.tools.get(name);
  if (!def) {
    return { content: JSON.stringify({ error: `tool "${name}" is not available in this call` }) };
  }
  const parsed = def.inputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      content: JSON.stringify({ error: `invalid arguments for ${name}: ${parsed.error.message}` }),
    };
  }

  const run = async (): Promise<unknown> => {
    try {
      return await (def.execute as (input: unknown) => unknown)(parsed.data);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };
  const gate = gateFor(spec, def);
  const guarded = gate ? () => gate.run(run) : run;

  let result: unknown;
  if (def.timeoutMs && def.timeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<unknown>((resolve) => {
      timer = setTimeout(
        () => resolve({ error: `${name} timed out after ${def.timeoutMs}ms` }),
        def.timeoutMs,
      );
    });
    try {
      result = await Promise.race([guarded(), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    result = await guarded();
  }

  return { content: typeof result === "string" ? result : JSON.stringify(result ?? null) };
}
