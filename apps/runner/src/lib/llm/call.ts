// The runner's model call, backed by the embedded OpenCode host.
//
// callModel is the one path every stage uses (walkthrough, classify,
// experts, narrator, polisher, autofix, reflection, retrospectives).
// It keeps the call envelope the stages were built around — timeout,
// transient-402 retry, usage/telemetry, artifacts, stream sink — and
// hands the actual loop to lib/opencode/.

import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_OPENROUTER_RETRY_WINDOW_MS,
  RUNNER_CALL_TIMEOUT_MS,
  parseProviderPreferences,
} from "../config.ts";
import { toOpenRouterRouting, type OpenRouterRequest } from "./routing.ts";
import { openStreamSink, type StreamSinkWriter } from "../streams.ts";
import { estimatePromptTokensWithMeta } from "../openrouter/tokens.ts";
import { instrumentTools, linkArtifact, startEventSpan } from "../run_events.ts";
import { callAgent as runSession, type AgentCallDeps } from "../opencode/call.ts";
import { getEngine } from "./host.ts";
import { isAbortError, isPermanent402, wrapSdkError } from "./errors.ts";
import { normalizeEvent } from "./stream_events.ts";
import type { ToolWrapper } from "../tool_def.ts";
import type { CallDeps, CallResult } from "../../types.ts";

// STEP_CAP bounds the agent loop. A model that does not reach a final
// answer within the cap gets the final turn with no tools.
export const STEP_CAP = 10;

// Session events that end a call's stream. The observer stops at the
// first one for its session, after writing everything before it.
const TERMINAL_EVENTS = new Set([
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

// How long the sink waits for the terminal event before it gives up.
const DRAIN_GRACE_MS = 1500;

function fallbackModels(deps: CallDeps): string[] {
  const env = deps.env as Record<string, string | undefined>;
  const fromEnv = Array.isArray(env.BOOP_OPENROUTER_MODEL_FALLBACKS)
    ? (env.BOOP_OPENROUTER_MODEL_FALLBACKS as unknown as string[])
    : typeof env.BOOP_OPENROUTER_MODEL_FALLBACKS === "string" &&
        env.BOOP_OPENROUTER_MODEL_FALLBACKS !== ""
      ? env.BOOP_OPENROUTER_MODEL_FALLBACKS.split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
  const explicit = Array.isArray(deps.models) ? deps.models : [];
  return (explicit.length > 0 ? explicit : fromEnv).filter((m) => m && m !== deps.model);
}

// OpenRouter's request options: the provider preferences (an explicit
// deps value wins over the BOOP_OPENROUTER_PROVIDER_* env) and the
// model chain, sent as one request so OpenRouter itself falls back.
function openRouterRequestFor(
  model: string,
  fallbacks: string[],
  env: Record<string, string | undefined>,
  explicit: CallDeps["providerRouting"],
): OpenRouterRequest | undefined {
  const request: OpenRouterRequest = {};
  const providerPrefs = toOpenRouterRouting(
    explicit ?? parseProviderPreferences(env as NodeJS.ProcessEnv),
  );
  if (providerPrefs) request.provider = providerPrefs;
  if (fallbacks.length > 0) request.models = [model, ...fallbacks];
  return request.provider || request.models ? request : undefined;
}

function reasoningOptions(deps: CallDeps): Pick<AgentCallDeps, "reasoningEffort"> {
  // OpenRouter's Reasoning.effort maps onto the provider's semantic
  // reasoning control; enabled/exclude have no request-level analogue
  // here. A model that does not reason ignores it.
  const effort = deps.reasoning?.effort;
  return effort && effort !== "none" ? { reasoningEffort: effort } : {};
}

// The one callable every stage and local script imports. The OpenRouter
// backend name is gone; the function is provider-neutral.
export async function callModel(prompt: string, deps: CallDeps): Promise<CallResult> {
  if (!deps.model) throw new Error("callModel: `model` is required");
  if (!prompt) throw new Error("callModel: `prompt` is required");

  const {
    env = process.env as Record<string, string>,
    system,
    stepCap = STEP_CAP,
    timeoutMs = RUNNER_CALL_TIMEOUT_MS,
    temperature,
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    log = () => {},
    errlog = () => {},
    streamSink,
    artifacts,
  } = deps;

  const startedAt = Date.now();
  // #1004: a replay serves the call from the recording and returns
  // before the provider host is resolved, so no key, catalog query, or
  // network request happens. A miss throws ReplayMissError, whose
  // message names the request hash; there is deliberately no live
  // fallback.
  if (deps.replay) {
    const promptTokens = estimatePromptTokensWithMeta(prompt, deps.model);
    const systemTokens = system
      ? estimatePromptTokensWithMeta(system, deps.model)
      : { tokens: 0, encodingName: promptTokens.encodingName, isExactMatch: promptTokens.isExactMatch };
    const totalPromptTokens = promptTokens.tokens + systemTokens.tokens;
    const result = await deps.replay.model({
      model: deps.model,
      prompt,
      ...(system !== undefined ? { system } : {}),
      ...(typeof temperature === "number" ? { temperature } : {}),
      stage: streamSink?.stage ?? deps.stage ?? "llm",
    });
    log("opencode", "replay completion", {
      model: result.model,
      stage: streamSink?.stage ?? deps.stage ?? "llm",
      inputTokens: result.usage.prompt_tokens,
      outputTokens: result.usage.completion_tokens,
      costUsd: result.usage.cost,
    });
    return { ...result, promptTokens: totalPromptTokens };
  }
  const engine = await getEngine(env as Record<string, string | undefined>);
  const providerConfig = engine.provider;
  const modelSpan = startEventSpan(deps.runEvents, "model_call", "opencode");

  const promptTokens = estimatePromptTokensWithMeta(prompt, deps.model);
  const systemTokens = system
    ? estimatePromptTokensWithMeta(system, deps.model)
    : { tokens: 0, encodingName: promptTokens.encodingName, isExactMatch: promptTokens.isExactMatch };
  const totalPromptTokens = promptTokens.tokens + systemTokens.tokens;

  const tools = instrumentTools(
    (deps.tools ?? []) as unknown[],
    modelSpan?.context,
    artifacts,
  ) as unknown as ToolWrapper[];

  log("opencode", "sending completion", {
    provider: providerConfig.providerID,
    model: deps.model,
    promptBytes: prompt.length,
    promptTokens,
    systemTokens,
    totalPromptTokens,
    timeoutMs,
    toolCount: tools.length,
    temperature: typeof temperature === "number" ? temperature : null,
    stepCap,
  });

  let sinkWriter: StreamSinkWriter | null = null;
  if (streamSink) {
    try {
      sinkWriter = await openStreamSink(streamSink, startedAt, { log, errlog });
    } catch (err) {
      errlog("opencode", "stream sink open failed; continuing without sink", {
        stage: streamSink.stage,
        path: streamSink.path,
        err: String(err instanceof Error ? err.message : err),
      });
      sinkWriter = null;
    }
  }

  // OpenRouter gets the model chain and routing in its own request, so
  // one attempt is enough. Other providers keep the adapter-side chain,
  // and the OpenRouter-only controls are reported rather than dropped.
  const fallbacks = fallbackModels(deps);
  const openRouter = providerConfig.providerID === "openrouter";
  const openRouterRequest = openRouter
    ? openRouterRequestFor(deps.model, fallbacks, env as Record<string, string | undefined>, deps.providerRouting)
    : undefined;
  if (!openRouter && (deps.providerRouting || parseProviderPreferences(env as NodeJS.ProcessEnv))) {
    log("opencode", "OpenRouter routing preferences do not apply to this provider; ignored", {
      provider: providerConfig.providerID,
    });
  }
  const candidates = openRouter ? [deps.model] : [deps.model, ...fallbacks];
  let lastError: unknown;
  try {
    for (const candidate of candidates) {
      try {
        // The session's final delta can land with the idle marker, after
        // the event loop is aborted. Track what the stream delivered so
        // the sink can fall back to the collected answer rather than
        // losing it.
        let sawText = false;
        let sawReasoning = false;
        const result = await runSession(prompt, {
          host: engine.host,
          registry: engine.registry,
          providerID: providerConfig.providerID,
          model: candidate,
          allowUnknownModel: providerConfig.providerID === "custom",
          locationDirectory: engine.locationDirectory,
          tools,
          system,
          stepCap,
          timeoutMs,
          temperature,
          maxOutputTokens,
          ...reasoningOptions(deps),
          ...(openRouterRequest ? { openRouterRequest } : {}),
          retryWindowMs:
            typeof deps.openrouterRetryWindowMs === "number"
              ? deps.openrouterRetryWindowMs
              : DEFAULT_OPENROUTER_RETRY_WINDOW_MS,
          sleep: deps.sleep,
          onSession: sinkWriter
            ? (sessionID) => {
                const controller = new AbortController();
                const drained = (async () => {
                  try {
                    for await (const event of engine.host.events.subscribe({
                      types: [
                        "session.step.started",
                        "session.step.ended",
                        "session.text.delta",
                        "session.reasoning.delta",
                        "session.tool.input.started",
                        "session.tool.input.ended",
                        "session.tool.success",
                        "session.tool.failed",
                        "session.idle",
                        "session.execution.succeeded",
                        "session.execution.failed",
                        "session.execution.interrupted",
                      ],
                      signal: controller.signal,
                    })) {
                      const data = (event as { data?: { sessionID?: string } }).data;
                      if (data?.sessionID !== sessionID) continue;
                      for (const record of normalizeEvent(event, sessionID)) {
                        if (record.type === "response.output_text.delta") sawText = true;
                        if (record.type === "response.reasoning_text.delta") sawReasoning = true;
                        await sinkWriter!.writeEvent(record);
                      }
                      if (TERMINAL_EVENTS.has(event.type)) break;
                    }
                  } catch {
                    // The subscription ends with the session; a partial
                    // stream is the honest record of where it stopped.
                  }
                })();
                // Let the observer reach the session's terminal event so
                // the last deltas land in the sink. Abort only after a
                // bounded wait: an abort first would drop buffered events.
                return async () => {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  const grace = new Promise<void>((r) => {
                    timer = setTimeout(r, DRAIN_GRACE_MS);
                  });
                  await Promise.race([drained, grace]);
                  clearTimeout(timer);
                  controller.abort();
                  await drained;
                };
              }
            : undefined,
        } as AgentCallDeps);

        if (candidate !== deps.model) {
          log("opencode", "fallback model served the call", { from: deps.model, to: candidate });
        }
        if (sinkWriter && result.text && !sawText) {
          await sinkWriter.writeEvent({
            type: "response.output_text.delta",
            itemId: "final",
            delta: result.text,
          });
        }
        if (sinkWriter && result.reasoning?.length && !sawReasoning) {
          await sinkWriter.writeEvent({
            type: "response.reasoning_text.delta",
            itemId: "reasoning",
            delta: result.reasoning.join(""),
          });
        }

        if (artifacts) {
          try {
            const ref = artifacts.recordPromptResponse(
              {
                stage: streamSink?.stage ?? deps.stage ?? "llm",
                prompt: system ? { system, user: prompt } : prompt,
                response: {
                  text: result.text,
                  ...(result.requestId ? { id: result.requestId } : {}),
                  ...(result.reasoning?.length
                    ? { reasoning: result.reasoning, reasoning_scope: "agent_call" }
                    : {}),
                },
                tokenUsage: result.usage,
                model: result.model,
                temperature: typeof temperature === "number" ? temperature : null,
              },
              {
                eventReference: Boolean(modelSpan),
                ...(modelSpan
                  ? { location: { stage: modelSpan.context.stage, scope: modelSpan.context.scope } }
                  : {}),
              },
            );
            linkArtifact(modelSpan, "passed", ref, { duration_ms: result.durationMs });
          } catch {
            // Artifact capture is observability, not correctness.
          }
        }

        modelSpan?.transition("passed", {
          model: result.model,
          input_tokens: result.usage.prompt_tokens,
          output_tokens: result.usage.completion_tokens,
          cost_usd: result.usage.cost,
          duration_ms: result.durationMs,
        });

        log("opencode", "completion", {
          model: result.model,
          durationMs: result.durationMs,
          stepCount: result.stepCount,
          forcedFinalTurn: result.forcedFinalTurn === true,
          inputTokens: result.usage.prompt_tokens,
          outputTokens: result.usage.completion_tokens,
          costUsd: result.usage.cost,
        });

        return { ...result, promptTokens: totalPromptTokens };
      } catch (err) {
        lastError = err;
        // A timeout, abort, or exhausted account ends the call: neither
        // a fallback model nor a retry can fix it.
        if (isAbortError(err) || isPermanent402(err)) throw err;
        if (candidate === candidates[candidates.length - 1]) break;
        errlog("opencode", "model failed; trying fallback", {
          from: candidate,
          err: String(err instanceof Error ? err.message : err),
        });
      }
    }
    throw lastError;
  } catch (err) {
    modelSpan?.transition("failed");
    if (isAbortError(err)) throw err;
    if (err instanceof Error && /^(\w+) completion failed/.test(err.message)) throw err;
    throw wrapSdkError(err, startedAt, providerConfig.label);
  } finally {
    if (sinkWriter) {
      try {
        const stats = await sinkWriter.finish();
        (stats.error ? errlog : log)("opencode", "stream sink closed", {
          stage: streamSink?.stage,
          path: streamSink?.path,
          events: stats.events,
          bytes: stats.bytes,
          summaryBytes: stats.summaryBytes,
          ...(stats.summaryTruncated ? { summaryTruncated: true } : {}),
          ...(stats.overCap ? { overCap: true } : {}),
          ...(stats.error ? { err: stats.error } : {}),
        });
      } catch (err) {
        errlog("opencode", "stream sink close failed", {
          stage: streamSink?.stage,
          path: streamSink?.path,
          err: String(err instanceof Error ? err.message : err),
        });
      }
    }
  }
}

