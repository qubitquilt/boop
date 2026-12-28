// One model call through the embedded OpenCode host.
//
// callAgent replaces callOpenRouter's SDK envelope. Each call is a
// fresh OpenCode session: the prompt is the only user message, the
// caller's tools and system text are installed for that session by the
// bridge, and the result is read back from the session's messages.
// Its return value matches CallResult so callers do not change.

import type { CallResult, UsageLike } from "../../types.ts";
import type { OpenRouterRequest } from "../llm/routing.ts";
import { SessionRegistry, type Host } from "./host.ts";
import { FORCED_FINAL_ANSWER_PROMPT, makeSessionSpec, type SessionSpec } from "./bridge.ts";
import type { ToolWrapper } from "../tool_def.ts";

export type AgentCallDeps = {
  host: Host;
  registry: SessionRegistry;
  providerID: string;
  // Model id as the provider's catalog spells it, with or without the
  // provider prefix ("minimax/minimax-m3" or "openrouter/auto").
  model: string;
  locationDirectory: string;
  tools?: readonly ToolWrapper[];
  system?: string;
  stepCap: number;
  timeoutMs: number;
  temperature?: number;
  maxOutputTokens?: number | null;
  reasoningEffort?: string;
  // OpenRouter request options (provider routing and the model
  // fallback chain), set only when the provider is openrouter.
  openRouterRequest?: OpenRouterRequest;
  // A custom provider registers its model in the host config even when
  // the catalog does not list it.
  allowUnknownModel?: boolean;
  // Budget guards, the SDK's maxCost / maxTokensUsed. Crossing either
  // grants the final no-tools turn.
  maxCostUsd?: number;
  maxTokensUsed?: number;
  // Transient-402 retry window (in_flight_budget_exhausted). Permanent
  // 402s and every other error fail on the first attempt.
  retryWindowMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  // Observes the session created for each attempt. The returned
  // cleanup runs when that attempt ends, whatever its outcome.
  onSession?: (sessionID: string) => (() => void | Promise<void>) | void;
};

export type AgentError = Error & {
  statusCode?: number;
  errorBody?: string;
  body?: string;
  nonRetryable?: boolean;
  // What the session spent before the throw, summed from the
  // assistant messages on file, plus the step count and the model
  // id. A session that died mid-run still spent its tokens; the
  // expert dispatch records a failed lens's cost row from these.
  usage?: UsageLike;
  stepCount?: number;
  model?: string;
};

type AssistantMessage = {
  id: string;
  type: "assistant";
  finish?: string;
  error?: { type?: string; message?: string; status?: number; response?: { body?: string } };
  content: Array<{ type: string; text?: string }>;
  cost?: number;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  };
};

const modelRefCache = new WeakMap<Host, Map<string, { providerID: string; id: string }>>();

export async function resolveModelRef(
  host: Host,
  location: { directory: string },
  providerID: string,
  model: string,
  allowUnknown = false,
): Promise<{ providerID: string; id: string }> {
  let cache = modelRefCache.get(host);
  if (!cache) {
    cache = new Map();
    modelRefCache.set(host, cache);
  }
  const key = `${providerID}/${model}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const listed = await host.model.list({ location });
  const candidates = new Set([model, `${providerID}/${model}`]);
  const found = listed.data.find((m) => m.providerID === providerID && candidates.has(m.id));
  if (!found && !allowUnknown) {
    throw new Error(`model unavailable: ${providerID}/${model}`);
  }
  const ref = found ? { providerID, id: found.id } : { providerID, id: model };
  cache.set(key, ref);
  return ref;
}

// Builds the SDK-shaped error the downstream classifiers read
// (isPermanent402, isTransient402, the stage retry helper).
export function providerError(err: NonNullable<AssistantMessage["error"]>): AgentError {
  const status = typeof err.status === "number" ? err.status : undefined;
  const message = err.message ?? "unknown provider error";
  const body = err.response?.body ?? message;
  const wrapped: AgentError = new Error(
    `OpenRouter completion failed${status ? ` (${status})` : ""}: ${message}`,
  );
  wrapped.statusCode = status;
  wrapped.errorBody = body;
  wrapped.body = body;
  return wrapped;
}

function isTransient402(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as AgentError;
  if (e.statusCode !== 402) return false;
  const raw = String(e.errorBody ?? e.body ?? "");
  return !(raw.includes("limit_source") && raw.includes("openrouter_credits"));
}

export function usageFromMessages(messages: readonly AssistantMessage[]): UsageLike {
  let input = 0;
  let output = 0;
  let cost = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  for (const m of messages) {
    input += m.tokens?.input ?? 0;
    output += m.tokens?.output ?? 0;
    cost += m.cost ?? 0;
    cacheRead += m.tokens?.cache?.read ?? 0;
    cacheWrite += m.tokens?.cache?.write ?? 0;
    reasoning += m.tokens?.reasoning ?? 0;
  }
  const usage: UsageLike = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    cost,
    cached_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: reasoning,
  };
  return usage;
}

// Stamps what the session already spent onto the error about to
// throw. Both throw sites below sit after `assistants` is read, so
// the spend is exact: a session that ran out of steps or died on a
// provider error burned real tokens the caller can still account
// for, even though no answer came back.
function spentBeforeThrow(
  err: AgentError,
  assistants: AssistantMessage[],
  modelId: string,
): AgentError {
  err.usage = usageFromMessages(assistants);
  err.stepCount = assistants.length;
  err.model = modelId;
  return err;
}

// Runs the call once. Throws on a provider error, a timeout, or an
// empty final answer. Returns the raw pieces; callAgent shapes them.
async function attempt(prompt: string, deps: AgentCallDeps, model: { providerID: string; id: string }) {
  const { host, registry } = deps;
  const location = { directory: deps.locationDirectory };
  const session = await host.sessions.create({ location });
  const spec: SessionSpec = makeSessionSpec(deps.tools ?? [], {
    system: deps.system,
    temperature: deps.temperature,
    maxOutputTokens: deps.maxOutputTokens,
    reasoningEffort: deps.reasoningEffort,
    openRouterRequest: deps.openRouterRequest,
    stepCap: deps.stepCap,
  });
  registry.set(session.id, spec);

  const sessionID = session.id;
  const cleanup = deps.onSession?.(sessionID);
  if (deps.maxCostUsd !== undefined || deps.maxTokensUsed !== undefined) {
    spec.budget = { maxCostUsd: deps.maxCostUsd, maxTokensUsed: deps.maxTokensUsed };
    spec.readUsage = async () => {
      const messages = (await host.sessions.context({ sessionID })) as unknown as Array<{ type: string }>;
      const usage = usageFromMessages(messages.filter((m) => m.type === "assistant") as AssistantMessage[]);
      return { cost: usage.cost ?? 0, tokens: (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) };
    };
  }

  try {
    await host.sessions.switchModel({ sessionID, model });
    await host.sessions.prompt({ sessionID, text: prompt });

    const waitForTurn = async (budgetMs: number): Promise<void> => {
      const deadline = AbortSignal.timeout(budgetMs);
      try {
        await host.sessions.wait({ sessionID }, { signal: deadline });
      } catch (err) {
        if (deadline.aborted) {
          await host.sessions.interrupt({ sessionID }).catch(() => undefined);
          const timeout = new Error(`openrouter run exceeded ${deps.timeoutMs}ms timeout`);
          timeout.name = "TimeoutError";
          throw timeout;
        }
        throw err;
      }
    };
    const readAssistants = async (): Promise<AssistantMessage[]> => {
      const messages = (await host.sessions.context({ sessionID })) as unknown as Array<{ type: string }>;
      return messages.filter((m): m is AssistantMessage & { type: string } => m.type === "assistant") as AssistantMessage[];
    };
    const throwIfFailed = (list: AssistantMessage[]): void => {
      const failed = [...list].reverse().find((m) => m.finish === "error" && m.error);
      if (failed?.error) {
        throw spentBeforeThrow(providerError(failed.error), list, model.id);
      }
    };
    const textOf = (list: AssistantMessage[]): string =>
      (list.at(-1)?.content ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("");
    // An assistant turn that stopped with nothing visible. The host
    // (opencode >= 2.6.7) no longer ends the session on one: it
    // appends a continuation prompt and asks again, twice, before
    // giving up. Below the cap that recovery is the host's business;
    // at the cap or budget stop it replaces the forced turn below, so
    // the recovered answer must carry the same partial flag.
    const isEmptyStop = (m: AssistantMessage): boolean =>
      m.finish === "stop" &&
      !m.content.some(
        (p) => p.type === "tool" || (p.type === "text" && typeof p.text === "string" && p.text.trim() !== ""),
      );

    const waitStartedAt = Date.now();
    await waitForTurn(deps.timeoutMs);

    let assistants = await readAssistants();
    throwIfFailed(assistants);

    let last = assistants.at(-1);
    let text = textOf(assistants);
    let recoveredByForcedFinalTurn = false;
    if (text.trim() === "") {
      // The session ended with no text. Two things can do that: the
      // provider returned nothing, or the model spent its last
      // (tool-less) turn thinking. The error says which, because
      // "the model returned no assistant text" reads like a
      // provider fault and sends the reader looking in the wrong
      // place.
      //
      // The tool-less turn comes from one of two stops, and each has
      // to be named. The step cap is one; the budget watchdog is the
      // other, and it stops the session far below the cap, so the
      // step count alone says nothing about what ended the turn.
      //
      // The earlier text of the session is NOT used as a fallback:
      // in the runs that hit this, the earlier text was a preamble
      // ("now let me check the test file"), and substituting it
      // would replace an accurate error with a parse failure
      // further downstream.
      const forcedByBudget = spec.forceFinal === true;
      const ranOutOfSteps = spec.modelCalls > deps.stepCap;
      const cause = forcedByBudget
        ? "the session hit its budget cap"
        : ranOutOfSteps
          ? `the model ran out of steps (cap ${deps.stepCap})`
          : null;
      if (cause) {
        // The tool-less final turn ended empty, but the session
        // holds the whole investigation: its tool results are in
        // context and only the answer is missing. Force one more
        // no-tools turn in this same session asking for the
        // findings so far, instead of discarding that work as an
        // empty failure. The turn still goes out with no tools
        // (modelCalls is past the cap / forceFinal), and it shares
        // the call's timeout budget rather than taking a second
        // full one. A recovered answer is flagged on the result so
        // consumers report partial coverage, never a clean pass; a
        // second empty turn falls through to the throw below with
        // the same honest error, and the expert still counts as
        // failed.
        const remainingMs = deps.timeoutMs - (Date.now() - waitStartedAt);
        if (remainingMs > 0) {
          await host.sessions.prompt({ sessionID, text: FORCED_FINAL_ANSWER_PROMPT });
          await waitForTurn(remainingMs);
          assistants = await readAssistants();
          throwIfFailed(assistants);
          last = assistants.at(-1);
          text = textOf(assistants);
          recoveredByForcedFinalTurn = text.trim() !== "";
        }
      }
      if (text.trim() === "") {
        throw spentBeforeThrow(
          new Error(
            cause
              ? `OpenRouter completion failed: ${cause} and returned no assistant text`
              : `OpenRouter completion failed: model returned no assistant text after ${spec.modelCalls} steps`,
          ),
          assistants,
          model.id,
        );
      }
    } else if (
      (spec.forceFinal === true || spec.modelCalls > deps.stepCap) &&
      assistants.slice(0, -1).some(isEmptyStop)
    ) {
      // The tool-less final turn ended empty and the host's own
      // continuation recovered it. Same partial answer as the forced
      // turn below, so flag it the same way.
      recoveredByForcedFinalTurn = true;
    }
    const reasoning = assistants
      .flatMap((m) => m.content)
      .filter((p) => p.type === "reasoning" && typeof p.text === "string")
      .map((p) => p.text as string);

    return {
      text,
      assistants,
      reasoning,
      requestId: last?.id,
      sessionID,
      ...(recoveredByForcedFinalTurn ? { forcedFinalTurn: true as const } : {}),
    };
  } finally {
    // Await the observer's drain: the last text delta arrives with the
    // final turn, and aborting without waiting drops it from the sink.
    await cleanup?.();
    registry.delete(sessionID);
    await host.sessions.remove({ sessionID }).catch(() => undefined);
  }
}

export async function callAgent(prompt: string, deps: AgentCallDeps): Promise<CallResult> {
  if (!deps.model) throw new Error("callAgent: `model` is required");
  if (!prompt) throw new Error("callAgent: `prompt` is required");
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const model = await resolveModelRef(
    deps.host,
    { directory: deps.locationDirectory },
    deps.providerID,
    deps.model,
    deps.allowUnknownModel === true,
  );

  const window = deps.retryWindowMs ?? 0;
  let backoff = 500;
  for (;;) {
    try {
      const out = await attempt(prompt, deps, model);
      return {
        text: out.text,
        usage: usageFromMessages(out.assistants),
        model: model.id,
        requestId: out.requestId,
        durationMs: now() - started,
        stepCount: out.assistants.length,
        ...(out.forcedFinalTurn ? { forcedFinalTurn: true } : {}),
        ...(out.reasoning.length > 0 ? { reasoning: out.reasoning } : {}),
      } as CallResult;
    } catch (err) {
      const elapsed = now() - started;
      if (isTransient402(err) && window > 0 && elapsed + backoff <= window) {
        await sleep(backoff);
        backoff = Math.min(Math.round(backoff * 1.5), 60_000);
        continue;
      }
      throw err;
    }
  }
}
