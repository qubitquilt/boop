// OpenRouter SDK call wrapper.
//
// Wraps the @openrouter/agent SDK's `callModel` in the runner's
// retry / abort / telemetry envelope. The contract is one
// `callOpenRouter` invocation returns one
// `{ text, usage, model, requestId, durationMs, stepCount, reasoning? }` shape.
//
// Three call sites fan in through this module:
//   - the walkthrough (walkthrough.ts) — no tools, single-shot
//   - the experts (experts.ts defaultExpert) — tools enabled
//   - the narrator (orchestrator.ts runNarrator) — tools enabled
//
// The walkthrough stays single-shot (no tools, no loop) because it
// is a small structured request that does not benefit from the
// loop and the prompt is shorter than the experts / narrator.
// Experts + narrator get the agent tool set (run_command,
// read_file, git_diff) defined in `../tools.ts`; the loop is bounded
// by `stopWhen: stepCountIs(STEP_CAP)` so a runaway agent cannot
// eat the Job's 30-min `activeDeadlineSeconds`.
//
// Reasoning capture:
//   The OpenRouter Responses API returns a `reasoning` output
//   item (separate from `message` items). Models with reasoning
//   enabled (deepseek-v4-flash-0731 with reasoning_effort>0,
//   o1/o3, claude with extended thinking, etc.) emit reasoning
//   deltas via `getReasoningStream()`. We collect them into
//   `CallResult.reasoning` and the protected response artifact.
//   Capture is bounded and does not request or enable reasoning.
//   Models that do not expose it leave the reasoning field absent.

import {
  OpenRouter,
  stepCountIs,
  maxCost,
  maxTokensUsed,
  callModel,
} from "@openrouter/agent";
import {
  RUNNER_CALL_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_OPENROUTER_RETRY_WINDOW_MS,
} from "../config.ts";
import { extractUsage, extractAggregateUsage, type AggregateUsage } from "./usage.ts";
import { stampErrorContext } from "./telemetry.ts";
import { estimatePromptTokensWithMeta } from "./tokens.ts";
import { openStreamSink, type StreamSinkWriter } from "../streams.ts";
import { instrumentTools, linkArtifact, startEventSpan, type EventSpan } from "../run_events.ts";
import type { CallDeps, CallResult, ChatResult, Ctx, ModelResult, ProviderPreferences } from "../../types.ts";

// STEP_CAP is the default step cap when ctx doesn't carry
// one. The agent SDK uses stepCountIs(STEP_CAP) as the
// agent-loop bound — a model that doesn't reach a final
// response after STEP_CAP tool turns gets the response cut
// off. 10 is the historical default; Ctx.stepCap (sourced
// from BOOP_STEP_CAP) wins when supplied.
export const STEP_CAP = 10;

// Per-call runaway guards, layered on top of stepCountIs. The
// agent SDK's built-in stop conditions replace the runner's
// hand-rolled arithmetic: maxCost caps the call's spend at the
// OpenRouter level (the model's own usage.cost), maxTokensUsed
// caps total tokens across the loop. A model that stops
// mid-tool-call on one of these conditions still gets its final
// turn — the parser's missing-END recovery handles the same
// shapes stopWhen produced pre-guard.
const CALL_MAX_COST_USD = 0.5;
const CALL_MAX_TOKENS_USED = 400_000;

type AnyTool = Parameters<typeof stepCountIs>[0] extends never ? never : unknown;

export async function callOpenRouter(
  prompt: string,
  deps: CallDeps = {} as CallDeps,
): Promise<CallResult> {
  const {
    model,
    env = process.env,
    client: injectedClient,
    callModel: injectedCallModel,
    tools,
    system,
    stepCap = STEP_CAP,
    timeoutMs = RUNNER_CALL_TIMEOUT_MS,
    temperature,
    // Q3 2026: per-call output-token cap. Defaults to
    // DEFAULT_MAX_OUTPUT_TOKENS (100k) when the caller doesn't
    // override. A `null` value disables the cap entirely
    // (useful for tests that want to assert on the request
    // shape without truncating). The ResponsesRequest field
    // is `maxOutputTokens` (camelCase); OpenRouter also
    // accepts the older `max_tokens` snake_case form. We send
    // both so the SDK doesn't strip either when validating.
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    // OpenRouter reasoning control. Omitted (undefined) → the
    // request carries no reasoning key and the model's default
    // thinking behaviour applies (right for walkthrough /
    // experts / narrator). Cheap one-shot callers pass
    // { effort: "low", exclude: true } so a reasoning model
    // doesn't spend the whole timeout thinking.
    reasoning,
    // BOOP-62: model fallback array. OpenRouter tries each
    // entry in order on error / moderation / rate-limit /
    // downtime before surfacing the failure. Both `model` and
    // `models` are valid on `ResponsesRequest`; we forward
    // `models` when present and leave `model` as the primary.
    models,
    // BOOP-62: provider-routing preferences. Forwarded
    // verbatim — OpenRouter applies them at routing time.
    provider,
    // BOOP-59: per-call prompt-cache key. OpenRouter uses
    // the key to reuse cached prompt prefixes across turns
    // and to sticky-route the same provider after a cache
    // hit (protects the cache). The workflow sets a per-run
    // default (`boop-<jobName>`); per-stage keys are layered
    // on top. An empty string is treated as absent — never
    // sends `promptCacheKey: ""` on the wire.
    promptCacheKey,
    // Broadcast session id (CallDeps.sessionId). Sent as
    // `session_id` on the request body, truncated to the API's
    // 256-char cap — the same guard the decisions client
    // applies. An empty string is treated as absent.
    sessionId,
    // BOOP-65: per-stage stream sink (see types.ts CallDeps).
    // Absent on runs without an artifact dir — the drain and
    // the disk writes are skipped entirely.
    streamSink,
    log = () => {},
    errlog = () => {},
    // BOOP-386: the transient-402 retry loop's wait. Injectable so
    // tests run the loop without real wall-clock delays.
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = deps;

  if (!model) {
    throw new Error("callOpenRouter: `model` is required");
  }
  if (!prompt) {
    throw new Error("callOpenRouter: `prompt` is required");
  }

  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("callOpenRouter: OPENROUTER_API_KEY is not set");
  }

  // BOOP-62: env-driven routing defaults. The runner-wide
  // BOOP_OPENROUTER_MODEL_FALLBACKS / BOOP_OPENROUTER_PROVIDER_*
  // env vars (parsed by loadConfig + parseProviderPreferences)
  // become the default for every call unless the caller passes
  // `models` / `provider` explicitly in deps. An explicit
  // per-call `models` / `provider` overrides the env. The env
  // path is what an operator pins on the Job; the deps path is
  // what a test (or a future per-expert override) uses.
  const envFallbacks = Array.isArray(env.BOOP_OPENROUTER_MODEL_FALLBACKS)
    ? (env.BOOP_OPENROUTER_MODEL_FALLBACKS as unknown as string[])
    : typeof env.BOOP_OPENROUTER_MODEL_FALLBACKS === "string" &&
        env.BOOP_OPENROUTER_MODEL_FALLBACKS !== ""
      ? env.BOOP_OPENROUTER_MODEL_FALLBACKS.split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : [];
  const resolvedModels =
    Array.isArray(models) && models.length > 0 ? models : envFallbacks;
const envProvider = parseEnvProvider(env);
const resolvedProvider = provider ?? envProvider ?? undefined;
const resolvedPromptCacheKey =
  typeof promptCacheKey === "string" && promptCacheKey !== ""
    ? promptCacheKey
    : typeof env.BOOP_OPENROUTER_PROMPT_CACHE_KEY === "string" &&
        env.BOOP_OPENROUTER_PROMPT_CACHE_KEY !== ""
      ? env.BOOP_OPENROUTER_PROMPT_CACHE_KEY
      : undefined;
// Broadcast session id: deps win, an empty string is absent,
// and the value is capped at the 256 chars the Broadcast docs
// allow — the same cap the decisions client applies. No env
// fallback: the session is run-scoped wiring (index.ts resolves
// it off ctx.jobName), not an operator knob.
const resolvedSessionId = broadcastSessionId(sessionId);

  // App identity sent on every outbound OpenRouter call as the
  // HTTP-Referer / X-OpenRouter-Title / X-OpenRouter-Categories
  // headers (the @openrouter/sdk maps `httpReferer` / `appTitle` /
  // `appCategories` onto those — verified in
  // `node_modules/@openrouter/sdk/esm/funcs/{chat,betaResponses}Send.js`).
  // All three are optional in SDKOptions; explicit values win over
  // the OPENROUTER_* env-var fallbacks inside `fillGlobals`. The
  // values come from the Job container env (forwarded by the
  // receiver's jobbuilder from the receiver's own env, which the
  // chart pins). Empty strings are dropped via `Object.fromEntries`
  // so a half-configured cluster doesn't ship empty headers.
  const client =
    injectedClient ??
    new OpenRouter({
      apiKey,
      ...buildAppIdentity(env),
    });
  // The standalone `callModel` export from `@openrouter/agent`
  // has signature `(client, request, options)` — the OpenRouter
  // instance is the first argument and the SDK then pulls
  // per-call config (timeout, baseURL, ...) off `client`. The
  // agent SDK exposes the same function as a method on the
  // OpenRouter class so most call sites write
  // `client.callModel(request)`. Production here uses the
  // standalone import (so a future refactor that swaps the
  // method for a free function does not have to touch this
  // file); we pass `client` explicitly. A previous version of
  // this code used `client.callModel.bind(client)` — JS does
  // not auto-bind across non-method calls, so the SDK crashed
  // on the first dispatch with `undefined is not an object
  // (evaluating 'this.options.client._options.timeoutMs')`.
  // The local-run smoke test against a real PR caught it
  // because the unit tests inject `deps.callOpenRouter` and
  // bypass the SDK entirely.
  const callModelFn =
    injectedCallModel ||
    ((req: unknown, opts: unknown) =>
      (callModel as unknown as (c: unknown, r: unknown, o: unknown) => Promise<ModelResult>)(
        client,
        req,
        opts,
      ));

  // BOOP-58: AbortSignal.timeout replaces the manual
  // AbortController + setTimeout + clearTimeout dance. Same
  // semantics (signal aborts after timeoutMs); no event-loop
  // leak because the timer is unref'd. The agent engine
  // composes its own per-dispatch signal on top, so the
  // run-wide ceiling still applies.
  const controllerSignal = AbortSignal.timeout(timeoutMs);
  // Pre-call token estimate. The model's authoritative
  // count lands in `usage.inputTokens` after the call; this
  // pre-flight count is approximate (o200k_base BPE for every
  // model today, regardless of vendor) but lets an operator
  // triage a huge prompt before paying the network round-trip.
  // Total = prompt + system prompt (if any) — the system
  // prompt is the largest single contributor on the
  // narrate call, often ~30k chars of SKILL.md + lens text,
  // and the operator wants to see that split.
  const promptTokens = estimatePromptTokensWithMeta(prompt, model);
  const systemTokens = system
    ? estimatePromptTokensWithMeta(system, model)
    : { tokens: 0, encodingName: promptTokens.encodingName, isExactMatch: promptTokens.isExactMatch };
  const totalPromptTokens = promptTokens.tokens + systemTokens.tokens;
  log("openrouter", "sending completion", {
    model,
    promptBytes: prompt.length,
    promptTokens,
    systemTokens,
    totalPromptTokens,
    encodingName: promptTokens.encodingName,
    tokenEstimateIsExact: promptTokens.isExactMatch,
    timeoutMs,
    toolCount: Array.isArray(tools) ? tools.length : 0,
    temperature: typeof temperature === "number" ? temperature : null,
  });
  const startedAt = Date.now();
  const modelSpan = startEventSpan(deps.runEvents, "model_call", "openrouter-agent");
  let completedCalls = 0;
  // Response IDs are private, invocation-local correlation keys, never events.
  const responseSpans = new Map<string, { span: EventSpan; durationMs: number } | null>();
  let correlationOverflow = false;

  const request = {
    model,
    ...(modelSpan ? {
      hooks: {
        PostModelCall: [{ handler: (payload: import("@openrouter/agent").PostModelCallPayload) => {
          completedCalls++;
          const call = startEventSpan(modelSpan.context, "model_call", "openrouter");
          call?.transition("passed", {
            model: payload.model,
            input_tokens: payload.usage?.inputTokens,
            output_tokens: payload.usage?.outputTokens,
            cost_usd: payload.usage?.cost,
            duration_ms: Math.round(payload.durationMs),
          });
          if (call && typeof payload.responseId === "string" && payload.responseId.length > 0 && payload.responseId.length <= 512) {
            if (responseSpans.has(payload.responseId)) responseSpans.set(payload.responseId, null);
            else if (responseSpans.size < 256) responseSpans.set(payload.responseId, { span: call, durationMs: Math.round(payload.durationMs) });
            else correlationOverflow = true;
          }
        } }],
      },
    } : {}),
    // BOOP-62: only set `models` when there is more than one
    // entry — a single-entry array is equivalent to `model`
    // and just adds bytes. The fallback chain after the primary.
    ...(Array.isArray(resolvedModels) && resolvedModels.length > 1
      ? { models: resolvedModels }
      : {}),
    // BOOP-62: provider-routing preferences (order / only /
    // ignore / quantizations / sort / maxPrice / etc). Resolved
    // from deps.provider, then from BOOP_OPENROUTER_PROVIDER_*
    // env vars parsed by parseEnvProvider below.
    ...(resolvedProvider ? { provider: resolvedProvider } : {}),
    // BOOP-59: prompt-cache key. OpenRouter uses this to
    // reuse cached prompt prefixes across turns and
    // sticky-route the same provider after a cache hit.
    // Resolved from deps.promptCacheKey, then
    // BOOP_OPENROUTER_PROMPT_CACHE_KEY env var. Omitted when
    // both are empty so we never send `promptCacheKey: ""`
    // on the wire.
    ...(resolvedPromptCacheKey
      ? { promptCacheKey: resolvedPromptCacheKey }
      : {}),
    // Broadcast session id. The SDK's ResponsesRequest schema
    // takes camelCase keys and remaps `sessionId` → `session_id`
    // when it serializes — a literal `session_id` key is NOT in
    // the schema, so it would be stripped at parse and silently
    // drop the grouping (pinned by the real-encoder test in
    // openrouter.test.ts). Grouped with the run's Decisions API
    // calls, which send the same `ctx.jobName` value.
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    input: [{ role: "user", content: prompt }],
    ...(system ? { instructions: system } : {}),
    // Q3 2026: cap the per-call output budget. The 2026-08-29
    // boop-214 incident cascade had OpenRouter returning 402
    // in_flight_budget_exhausted for a 65k request against a
    // 31k budget. The SDK takes `maxOutputTokens` (camelCase)
    // on the top-level `ResponsesRequest`. BOOP-60: we send
    // camelCase only — the older snake_case `max_tokens` alias
    // is normalised by OpenRouter but the SDK only carries
    // camelCase forward, so the belt-and-suspenders fallback
    // the pre-0.9 code shipped with is unnecessary post-0.9.
    ...(typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? { maxOutputTokens }
      : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? {
          tools: instrumentTools(tools, modelSpan?.context, deps.artifacts),
          // Layered stop conditions (agent SDK built-ins): step
          // cap bounds tool turns; maxCost bounds the call's
          // spend; maxTokensUsed bounds the loop's total token
          // burn. Any one of them halts the loop and grants a
          // final turn, so the parser sees the same shapes the
          // step cap alone produced pre-guard.
          stopWhen: [
            stepCountIs(stepCap),
            maxCost(CALL_MAX_COST_USD),
            maxTokensUsed(CALL_MAX_TOKENS_USED),
          ] as AnyTool,
        }
      : {}),
    ...(typeof temperature === "number" && Number.isFinite(temperature)
      ? { temperature }
      : {}),
    // OpenRouter reasoning control (see CallDeps.reasoning).
    // Passed through verbatim; OpenRouter normalises the shape
    // per model family (effort → reasoning_effort for OpenAI-
    // style, enabled:false → thinking disabled for Anthropic-
    // style).
    ...(reasoning ? { reasoning } : {}),
    // BOOP-58: throw on empty final output instead of
    // surfacing empty assistant text. The SDK's
    // `strictFinalResponse: true` is the documented way to
    // reject empty `output` even after tool rounds; without
    // the flag the SDK retries once internally and accepts
    // empty text. We surface the failure as an SDK error
    // that `wrapSdkError` formats into the standard
    // "OpenRouter completion failed (<status>): <msg>" shape.
    strictFinalResponse: true,
  };
  // BOOP-57: SDK-native retries. We pass `retries` and
  // `retryCodes` on the per-call RequestOptions so the client
  // SDK's retry engine does the work — it natively honors
  // Retry-After (RFC 7231) and the unofficial `retry-after-ms`
  // header, applies backoff with jitter, and bounds the loop
  // by elapsed time. The pre-BOOP-57 manual loop was a
  // reimplementation of these features; it also double-retried
  // 5xx (the SDK already retries ["5XX"] by default) and let
  // each internal retry run for the SDK's default 1-hour
  // window, masked only by the 25-min AbortController. The
  // configuration:
  //   - retryCodes: ["429","5XX"] (BOOP-386). The SDK default is
  //     ["5XX"] only; adding 429 covers the other code the
  //     2026-08-29 boop-214 cascade produced. 402 is NOT here:
  //     the SDK's retry engine sees only status codes, and the
  //     402 body separates permanent (openrouter_credits) from
  //     transient (in_flight_budget_exhausted). Retrying every
  //     402 at SDK level is what made a dead account stall the
  //     full retry window per call (BOOP-386). The runner owns
  //     the transient-402 loop instead — see the catch below.
  //     We do NOT retry 4xx beyond that (400/401/403 are caller
  //     errors; 404 is "model gone" — retrying won't help).
  //   - retries.backoff.maxElapsedTime: 6 min by default
  //     (DEFAULT_OPENROUTER_RETRY_WINDOW_MS) — bounded well
  //     under the 25-min call ceiling. Operators tighten via
  //     BOOP_OPENROUTER_RETRY_WINDOW_MS on the Job. Setting it
  //     to 0 disables retries entirely (`strategy: "none"`),
  //     including the runner-owned transient-402 loop.
  //   - retries.backoff: matches the pre-BOOP-57 behavior —
  //     500ms initial, 60s max, exponent 1.5, ±1s jitter —
  //     which is identical to the SDK's defaults so a missed
  //     override just inherits OpenRouter's documented policy.
// Note: the agent engine composes run-signal + caller signal
// per dispatch, and skips the SDK's `timeoutMs` wiring when a
// signal is present. Our `AbortSignal.timeout`-based timeout
// (BOOP-58) is unaffected by this; it remains the outer
// wall-clock ceiling.
  const retryWindowMs =
    typeof deps.openrouterRetryWindowMs === "number" &&
    Number.isFinite(deps.openrouterRetryWindowMs) &&
    deps.openrouterRetryWindowMs >= 0
      ? deps.openrouterRetryWindowMs
      : DEFAULT_OPENROUTER_RETRY_WINDOW_MS;
  const options: {
    signal: AbortSignal;
    retries?: { strategy: "backoff"; backoff: { initialInterval: number; maxInterval: number; exponent: number; maxElapsedTime: number } } | { strategy: "none" };
    retryCodes?: string[];
  } = {
    signal: controllerSignal,
    ...(retryWindowMs > 0
      ? {
          retries: {
            strategy: "backoff",
            backoff: {
              initialInterval: 500,
              maxInterval: 60_000,
              exponent: 1.5,
              maxElapsedTime: retryWindowMs,
            },
          },
          // BOOP-386: 402 is out of the SDK retry matrix. The
          // SDK's engine sees only status codes, but the 402
          // body separates permanent (openrouter_credits — never
          // retry) from transient (in_flight_budget_exhausted).
          // The runner owns the transient-402 loop in the catch
          // below; permanent 402s fail fast.
          retryCodes: ["429", "5XX"],
        }
      : { retries: { strategy: "none" as const } }),
  };

  // BOOP-65: open the stream sink BEFORE the call (ticket scope
  // 3). The file is opened here and closed in the matching finally
  // below, so the catch blocks stay stream-agnostic: any throw —
  // SDK error, AbortError, maxCost / maxTokensUsed stop — leaves
  // the partial stream on disk. A call that fails before the SDK
  // yields any event leaves a 0-event file, which is itself the
  // honest record of "the expert never got to think".
  let sinkWriter: StreamSinkWriter | null = null;
  if (streamSink) {
    try {
      sinkWriter = await openStreamSink(streamSink, startedAt, { log, errlog });
    } catch (err) {
      errlog("openrouter", "stream sink open failed; continuing without sink", {
        stage: streamSink.stage,
        path: streamSink.path,
        err: String(err instanceof Error ? err.message : err),
      });
      sinkWriter = null;
    }
  }
  // The concurrent drain promise. Started as soon as the ModelResult
  // exists; awaited in the finally before the sink closes so every
  // event the SDK produced (including the ones buffered after
  // getText() resolved) lands in the JSONL.
  let drainPromise: Promise<void> | null = null;

  try {
    let result: ModelResult;
    try {
      result = await callModelFn(request, options);
    } catch (err) {
      // BOOP-386: permanent 402 (account out of credits) fails
      // immediately — no retries, no placeholder walkthrough. The
      // wrapped error keeps the body, so downstream guards
      // (walkthrough, narrate) re-detect it with isPermanent402().
      if (isPermanent402(err)) {
        throw wrapSdkError(err, startedAt);
      }
      // BOOP-386: transient 402 (in_flight_budget_exhausted) keeps
      // the boop-214 cascade resilience. 402 is out of the SDK's
      // retryCodes — the SDK's engine sees only status codes while
      // the permanent/transient split lives in the response body —
      // so the runner owns this loop. Retry-After / retry-after-ms
      // are honoured when the SDK attaches headers (same contract
      // the SDK's own engine had), falling back to the same backoff
      // curve, bounded by the same retry window. An exhausted
      // window surfaces as the standard wrapped 402.
      if (isTransient402(err) && retryWindowMs > 0) {
        result = await retryTransient402({
          callModelFn,
          request,
          options,
          firstErr: err,
          startedAt,
          retryWindowMs,
          sleep,
          log,
        });
      } else if (isAbortError(err)) {
        // Abort-class errors (AbortError, TimeoutError,
        // RequestTimeoutError — see isAbortError) propagate
        // unchanged so the orchestrator can recognise the
        // timeout-kill shape and fire the `exceeded X-min
        // timeout` branch.
        throw err;
      } else {
        // Exhausted retries, non-retryable status. Wrap the SDK
        // error so the caller sees the standard "OpenRouter
        // completion failed (<status>): <msg>" shape — without
        // this, a 402 from callModel surfaces as a raw
        // PaymentRequiredResponseError and the orchestrator's
        // log line loses the status-code context.
        throw wrapSdkError(err, startedAt);
      }
    }

    // BOOP-65: drain the full SDK event stream concurrently with
    // getText/getResponse. The SDK documents that multiple
    // consumers may iterate the stream concurrently, so this does
    // not extend wall time — the events were paid for by the same
    // network round-trip. One JSON line per event, raw SDK shape
    // plus a `t` offset-from-call-start in ms (ticket scope 2).
    if (sinkWriter && typeof result.getFullResponsesStream === "function") {
      drainPromise = drainResponseStream(result, sinkWriter);
    }

    // Drain the reasoning stream concurrently with text + response.
    // The SDK populates `getReasoningStream()` from the same
    // event buffer as `getText()` / `getResponse()`, so reading
    // the stream here does not block on a separate network call
    // — the events were already buffered by the time `callModel`
    // resolved. We capture into an array so the caller can ship
    // it to the protected artifact without re-iterating.
    // The getter is typed in the local `ModelResult` (verified in
    // the installed 0.9.0 .d.ts) — no `as unknown as` cast.
    // Named `reasoningChunks` to avoid shadowing the request-side
    // `reasoning` control destructured from deps above.
    const reasoningChunks: string[] = [];
    const reasoningCap = 262_144;
    let reasoningChars = 0;
    let reasoningTruncated = false;
    try {
      if (typeof result.getReasoningStream === "function") {
        for await (const delta of result.getReasoningStream()) {
          if (typeof delta === "string" && delta.length > 0) {
            const remaining = reasoningChunks.length < 4096 ? reasoningCap - reasoningChars : 0;
            if (remaining > 0) {
              const chunk = delta.slice(0, remaining);
              reasoningChunks.push(chunk);
              reasoningChars += chunk.length;
            }
            if (delta.length > remaining) reasoningTruncated = true;
          }
        }
      }
    } catch {
      // Reasoning capture is best-effort; a parse failure on
      // the reasoning stream must not abort the call (the
      // assistant text + tool calls already succeeded).
    }


    let text: string;
    let response: ChatResult;
    // BOOP-56: consume `getUsage()` (aggregate across every
    // model call in the loop) in parallel with the per-round
    // text + response. `getUsage()` never rejects; on a failed
    // run it returns the totals accrued so far. The aggregate
    // holds token/cost totals and the true model-call count,
    // but no per-round detail (costDetails breakdown,
    // serverToolUseDetails, request_id) — those come from
    // `getResponse().usage` (final round). We consume both.
    // The local ModelResult type does not yet declare
    // getUsage(); runtime + upstream .d.ts do.
    let aggregate: AggregateUsage | null = null;
    try {
      text = await result.getText();
      response = await result.getResponse();
      const ru = result as unknown as {
        getUsage?: () => Promise<AggregateUsage>;
      };
      if (typeof ru.getUsage === "function") {
        aggregate = await ru.getUsage();
      }
    } catch (err) {
      if (isAbortError(err)) {
        throw err;
      }
      const wrappedErr = wrapSdkError(err, startedAt);
      errlog("openrouter", "sdk call failed", {
        status: wrappedErr.statusCode,
        message: String((err as { message?: unknown })?.message ?? err),
        wrappedMessage: wrappedErr.message,
        errorName: (err as { name?: string })?.name,
        contentType: wrappedErr.errorContentType,
        body: wrappedErr.errorBody,
        raw: wrappedErr.raw,
        stack: wrappedErr.stackDetail,
      });
      throw wrappedErr;
    }

    // BOOP-58: empty-text guard moved to `strictFinalResponse: true`
    // on the request. The SDK throws on empty `output` even after
    // tool rounds; without the flag it retries once internally and
    // accepts empty text. The throw is now SDK-shaped (caught by the
    // getText/getResponse catch above) and surfaces as
    // `OpenRouter completion failed (<status>): <msg>` via
    // wrapSdkError. Tests that exercised the old "returned no
    // assistant text" message now expect the wrapped shape.

    // The reasoning stream drained before/during getText(); log a
    // summary line so an operator scanning the run log sees the
    // reasoning count without opening the artifact. The full
    // content is captured into CallResult.reasoning and the
    // protected response artifact, never into events or logs.
    if (reasoningChunks.length > 0) {
      log("openrouter", "reasoning captured", {
        chunks: reasoningChunks.length,
        chars: reasoningChunks.reduce((n, s) => n + s.length, 0),
      });
    }

    let stepCount = 1;
    // BOOP-56: prefer the aggregate's true model-call count
    // over the old toolCalls.length + 1 derivation. A turn with
    // N parallel tool calls reports N+1 with the old derivation
    // — modelCalls is the actual number of model dispatches.
    // Falls back to the old derivation when the aggregate is
    // absent (older SDKs, future regressions).
    if (typeof aggregate?.modelCalls === "number" && aggregate.modelCalls > 0) {
      stepCount = aggregate.modelCalls;
    } else {
      try {
        if (typeof result.getToolCalls === "function") {
          const toolCalls = await result.getToolCalls();
          stepCount = (Array.isArray(toolCalls) ? toolCalls.length : 0) + 1;
        }
      } catch {
        // fall back to 1
      }
    }

    const finishedAt = Date.now();
    // BOOP-56: merge aggregate totals + per-round detail.
    // When `getUsage()` returns a non-null aggregate, the totals
    // (tokens/cost) come from the aggregate so the dashboard sees
    // every turn's spend, not just the last. When the aggregate
    // is null (older SDK, future regression), fall back to the
    // per-round response — preserves pre-BOOP-56 behavior.
    const perRound = extractUsage(response);
    const usage: import("../../types.ts").UsageLike = aggregate
      ? {
          ...perRound,
          // Aggregate totals override per-round totals.
          ...extractAggregateUsage(aggregate),
        }
      : perRound;
    // BOOP-19: capture prompt + response + token usage
    // after the SDK returns, before the wrapper hands the
    // result back. `model` (resolved from the response, so a
    // fallback's model id is what replays) and the per-stage
    // `temperature` ride the payload so the artifact bundle
    // is replayable. Fire-and-forget: uploadArtifact is
    // best-effort (222f); the call's own result is not
    // gated on the artifact POST landing.
    if (deps.artifacts) {
      try {
        const ref = deps.artifacts.recordPromptResponse({
          stage: streamSink?.stage ?? "openrouter",
          prompt: system ? { system, user: prompt } : prompt,
          response: {
            text,
            id: typeof response?.id === "string" ? response.id : undefined,
            ...(reasoningChunks.length ? {
              reasoning: reasoningChunks,
              reasoning_scope: "agent_call",
              ...(reasoningTruncated ? { reasoning_truncated: true } : {}),
            } : {}),
          },
          tokenUsage: usage,
          model: response?.model || model,
          temperature: typeof temperature === "number" ? temperature : null,
        }, {
          eventReference: Boolean(modelSpan),
          ...(modelSpan ? { location: { stage: modelSpan.context.stage, scope: modelSpan.context.scope } } : {}),
        });
        // The text belongs to the final response, but the reasoning stream
        // spans every turn. Do not attribute multi-turn reasoning to one turn.
        // Missing or ambiguous response IDs deliberately have no link.
        const capturedSpan = !correlationOverflow && typeof response?.id === "string"
          ? responseSpans.get(response.id) : undefined;
        const agentReasoning = reasoningChunks.length > 0 &&
          ((Array.isArray(tools) && tools.length > 0) || completedCalls > 1 || (aggregate?.modelCalls ?? 0) > 1);
        linkArtifact(capturedSpan ? (agentReasoning ? modelSpan : capturedSpan.span) : undefined,
          "passed", ref, { duration_ms: agentReasoning ? finishedAt - startedAt : capturedSpan?.durationMs });
      } catch {
        // Artifact capture is observability, not correctness.
      }
    }
    // Use the SDK's source fields, not the zero-filled compatibility mapper.
    const actualUsage = response?.usage ? (aggregate ?? response.usage) : undefined;
    modelSpan?.transition("passed", completedCalls > 0 ? {
      duration_ms: finishedAt - startedAt,
    } : {
      model: response?.model,
      input_tokens: typeof actualUsage?.inputTokens === "number" ? actualUsage.inputTokens :
        typeof actualUsage?.promptTokens === "number" ? actualUsage.promptTokens : undefined,
      output_tokens: typeof actualUsage?.outputTokens === "number" ? actualUsage.outputTokens :
        typeof actualUsage?.completionTokens === "number" ? actualUsage.completionTokens : undefined,
      cost_usd: actualUsage?.cost,
      duration_ms: finishedAt - startedAt,
    });
    return {
      text,
      usage,
      model: response?.model || model,
      requestId: typeof response?.id === "string" ? response.id : undefined,
      durationMs: finishedAt - startedAt,
      stepCount,
      promptTokens: totalPromptTokens,
      ...(reasoningChunks.length > 0 ? { reasoning: reasoningChunks } : {}),
    };
  } catch (err) {
    modelSpan?.transition("failed");
    throw err;
  } finally {
    // BOOP-65: close the sink no matter how the call ended. The
    // drain is awaited first so events still buffered when
    // getText()/getResponse() resolved (or when the body threw)
    // land in the JSONL before the file handle closes. finish()
    // regenerates the summary digest from the JSONL and writes
    // meta.json; both are best-effort — a sink failure must not
    // mask the call's own result or error.
    if (sinkWriter) {
      if (drainPromise) {
        try {
          await drainPromise;
        } catch {
          // drainResponseStream never rejects; belt-and-suspenders
          // so a close-path throw can't mask the call's outcome.
        }
      }
      try {
        const stats = await sinkWriter.finish();
        const sinkLog = stats.error ? errlog : log;
        sinkLog("openrouter", "stream sink closed", {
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
        errlog("openrouter", "stream sink close failed", {
          stage: streamSink?.stage,
          path: streamSink?.path,
          err: String(err instanceof Error ? err.message : err),
        });
      }
    }
  }
}

// drainResponseStream consumes the SDK's full event stream and
// appends one JSON line per event to the sink. Never rejects: the
// stream can legitimately die mid-flight (AbortError on timeout,
// 402 mid-loop, parse failure) — the events received so far are
// exactly the partial stream the ticket wants preserved, and the
// throw that killed the stream is the caller's error to surface.
async function drainResponseStream(
  result: ModelResult,
  sinkWriter: StreamSinkWriter,
): Promise<void> {
  try {
    const stream = result.getFullResponsesStream?.();
    if (!stream) return;
    for await (const event of stream) {
      await sinkWriter.writeEvent(event);
    }
  } catch {
    // Partial stream stands; the sink's meta records the write
    // errors (if any) via writeEvent's own guard.
  }
}

/**
 * Recognize every error shape that signals "the SDK call was killed
 * by an abort signal" so the runner can short-circuit wrapSdkError
 * and the orchestrator's `killed=true` / `timeoutMs` branch.
 *
 * Three shapes exist on the abort path:
 *   - `AbortError` — Node's manual `AbortController.abort()`.
 *   - `TimeoutError` — Node's native DOMException thrown when
 *     `AbortSignal.timeout(ms)` fires (Node 22+).
 *   - `RequestTimeoutError` — `@openrouter/sdk`'s HTTP wrapper that
 *     catches the DOMException and rethrows as a typed error
 *     (verified in @openrouter/sdk/esm/lib/sdks.js:211-215).
 *
 * The runner builds `AbortSignal.timeout(timeoutMs)` at sdk.ts:217
 * so production timeouts arrive as `RequestTimeoutError`. The
 * pre-fix classification only matched `AbortError`, so a real
 * timeout was wrapped by wrapSdkError and the orchestrator's
 * `killed=true` / `timeoutMs=RUNNER_CALL_TIMEOUT_MS` branch never
 * fired — surfacing as a generic "OpenRouter completion failed"
 * instead of the "exceeded X-min timeout" the workflow expects.
 */
const ABORT_ERROR_NAMES: ReadonlySet<string> = new Set([
  "AbortError",
  "TimeoutError",
  "RequestTimeoutError",
]);

// BOOP-386: permanent 402 — account out of credits, never retry.
// OpenRouter returns `{"error":{"message":"...","limit_source":"openrouter_credits"}}`
// for this case. Transient 402 (in_flight_budget_exhausted) keeps
// the normal retry path.
export function isPermanent402(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const e = err as { statusCode?: unknown; errorBody?: unknown; body?: unknown };
  if (e.statusCode !== 402) return false;
  const raw = String(e.errorBody ?? e.body ?? "");
  return raw.includes("limit_source") && raw.includes("openrouter_credits");
}

// BOOP-386: a 402 that is not permanent is transient
// (in_flight_budget_exhausted — the in-flight budget resets as the
// parallel experts drain). The runner's retry loop below treats
// every non-permanent 402 as transient.
function isTransient402(err: unknown): boolean {
  return (
    err != null &&
    typeof err === "object" &&
    (err as { statusCode?: unknown }).statusCode === 402 &&
    !isPermanent402(err)
  );
}

/**
 * BOOP-386: the one fail-fast guard the degradation consumers
 * share. The walkthrough used to turn every failure into the
 * placeholder and the narrator into a partial-failure review; a
 * permanent 402 must fail the run instead. The review flagged the
 * duplicated log-and-rethrow at both sites (O1) and the missing
 * nonRetryable stamp that let the stage retry helper burn the
 * remaining attempts on a dead account (O2).
 *
 * For a permanent 402: log once, stamp `nonRetryable: true` (the
 * QUB-91 contract the stage retry helper honours — the rethrow
 * skips the remaining stage attempts and the backoff sleeps), and
 * throw. The error keeps its wrapped body, so the run-level
 * failure comment names credit exhaustion via the message.
 * Everything else returns normally and the caller keeps its
 * existing degradation path.
 */
export function rethrowIfPermanent402(
  err: unknown,
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
  stage: string,
  extra?: Record<string, unknown>,
): void {
  if (!isPermanent402(err)) return;
  log(stage, "permanent 402 (credits exhausted); failing fast", {
    err: String(err instanceof Error ? err.message : err),
    errorName: err instanceof Error ? err.name : undefined,
    ...extra,
  });
  if (err != null && typeof err === "object") {
    (err as { nonRetryable?: boolean }).nonRetryable = true;
  }
  throw err;
}

// BOOP-386: the runner-owned transient-402 retry loop. 402 is out
// of the SDK's retryCodes (see the options construction above) —
// the SDK's engine sees only status codes while the permanent /
// transient split lives in the response body — so this loop is the
// only retry path a transient 402 has. It mirrors the contract the
// SDK-level retry had for 402 before BOOP-386: Retry-After /
// retry-after-ms headers honoured when the SDK attaches them
// (parseRetryAfterMs below), otherwise the same backoff curve,
// bounded by the same retry window. The loop classifies every
// attempt itself (it is called from inside callOpenRouter's catch,
// so a raw rethrow would bypass the wrap-and-classify path):
// permanent 402 and other hard failures surface as the standard
// wrapped error, abort-class errors propagate unchanged, and an
// exhausted window rethrows the last transient 402 wrapped.
async function retryTransient402(args: {
  callModelFn: (req: unknown, opts: unknown) => Promise<ModelResult>;
  request: unknown;
  // The per-call RequestOptions shape (see the options
  // construction above). The retries union is kept loose here so
  // the helper reads the backoff knobs without duplicating the
  // SDK-facing RequestOptions type.
  options: {
    signal?: AbortSignal;
    retries?: { strategy?: unknown; backoff?: { initialInterval?: number; maxInterval?: number; exponent?: number } } | { strategy: "none" };
  };
  firstErr: unknown;
  startedAt: number;
  retryWindowMs: number;
  sleep: (ms: number) => Promise<void>;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
}): Promise<ModelResult> {
  const { callModelFn, request, options, firstErr, startedAt, retryWindowMs, sleep, log } = args;
  const retryOptions = options.retries as { strategy?: unknown; backoff?: { initialInterval?: number; maxInterval?: number; exponent?: number } } | undefined;
  const backoff = retryOptions?.strategy === "backoff" ? retryOptions.backoff : undefined;
  const initialInterval = backoff?.initialInterval ?? 500;
  const maxInterval = backoff?.maxInterval ?? 60_000;
  const exponent = backoff?.exponent ?? 1.5;
  const deadline = Date.now() + retryWindowMs;
  let lastErr: unknown = firstErr;
  // attempt 1 is the first retry; the initial attempt ran in the
  // caller before this loop was entered.
  for (let attempt = 1; ; attempt++) {
    // Honour Retry-After / retry-after-ms when the SDK attached
    // headers to the thrown value; otherwise fall back to the
    // same curve the SDK-level engine used (no jitter — the
    // deadline, not the jitter, is the bound that matters here).
    const headers = (lastErr as { headers?: unknown } | null)?.headers;
    const retryAfterMs = parseRetryAfterMs(headers);
    const curve = Math.min(initialInterval * Math.pow(exponent, attempt - 1), maxInterval);
    const waitMs = retryAfterMs ?? curve;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // Window exhausted. Surface the last transient 402 in the
      // standard wrapped shape — the same shape the SDK-level
      // retry produced when its window ran out.
      throw wrapSdkError(lastErr, startedAt);
    }
    const boundedWait = Math.min(waitMs, remaining);
    log("openrouter", "transient 402 (in-flight budget exhausted); retrying", {
      attempt,
      waitMs: boundedWait,
      windowRemainingMs: Math.max(0, remaining - boundedWait),
    });
    await sleep(boundedWait);
    // The per-call AbortSignal (BOOP-58) still governs the loop:
    // if the deadline fired during the wait, the next call throws
    // the SDK's abort-shaped error, which isAbortError classifies
    // and the loop propagates unchanged — same shape a deadline
    // hit mid-SDK-retry produced before BOOP-386.
    try {
      return await callModelFn(request, options);
    } catch (e) {
      if (isPermanent402(e)) {
        throw wrapSdkError(e, startedAt);
      }
      if (isAbortError(e)) {
        throw e;
      }
      if (!isTransient402(e)) {
        throw wrapSdkError(e, startedAt);
      }
      lastErr = e;
    }
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "name" in err &&
    typeof (err as { name?: unknown }).name === "string" &&
    ABORT_ERROR_NAMES.has((err as { name: string }).name)
  );
}

function wrapSdkError(err: unknown, startedAt: number): Error & {
  statusCode?: number;
  errorContentType?: string;
  errorBody?: string;
  durationMs?: number;
  raw?: string;
  stackDetail?: string;
} {
  const e = err as { statusCode?: number; message?: unknown; body?: unknown; contentType?: unknown; stack?: string };
  const status = e && typeof e === "object" && "statusCode" in e ? e.statusCode : undefined;
  const message = e && typeof e === "object" && "message" in e ? String(e.message) : String(err);
  const body = e && typeof e === "object" && "body" in e ? String(e.body).slice(0, 500) : undefined;
  const contentType =
    e && typeof e === "object" && "contentType" in e ? String(e.contentType) : undefined;
  const raw = (() => {
    try {
      return JSON.stringify(err, Object.getOwnPropertyNames(err as object));
    } catch {
      return undefined;
    }
  })();
  const stackDetail =
    e && typeof e === "object" && typeof e.stack === "string"
      ? e.stack.split("\n").slice(0, 5).join("\n")
      : undefined;
  const wrappedErr = new Error(
    `OpenRouter completion failed${status ? ` (${status})` : ""}: ${message}`,
  ) as Error & {
    statusCode?: number;
    errorContentType?: string;
    errorBody?: string;
    durationMs?: number;
    raw?: string;
    stackDetail?: string;
  };
  stampErrorContext(
    wrappedErr,
    status,
    contentType,
    body,
    Date.now() - startedAt,
  );
  wrappedErr.raw = raw;
  wrappedErr.stackDetail = stackDetail;
  return wrappedErr;
}

// BOOP-63: stable, JSON-safe shape for the on-disk artifact.
// Every field is optional except message + name; the wrapped
// SDK Error from wrapSdkError carries the full set, a plain
// Error carries only message + name + stack, and a non-Error
// throw (string or arbitrary value) coerces to message.
// The schema version pin lets the dashboard ingest the file
// without coordination when the shape evolves.
export type SerializedExpertFailure = {
  schema: "boop-expert-failure/v1";
  name: string;
  error: {
    message: string;
    name: string;
    statusCode?: number;
    contentType?: string;
    body?: string;
    durationMs?: number;
    raw?: string;
    stackDetail?: string;
    retryAfterMs?: number;
  };
};

const SERIALIZED_BODY_CAP = 2_000;
const SERIALIZED_RAW_CAP = 4_000;

/**
 * Parse the SDK's `headers` field for `Retry-After` /
 * `retry-after-ms` and return ms. The SDK attaches a real
 * Headers instance to its PaymentRequiredResponseError,
 * TooManyRequestsResponseError, and the OpenRouterError base
 * class; `wrapSdkError` does not currently read headers, so
 * the helper pulls them from the raw thrown value here.
 */
function parseRetryAfterMs(headers: unknown): number | null {
  if (
    !headers ||
    typeof headers !== "object" ||
    typeof (headers as { get?: unknown }).get !== "function"
  ) {
    return null;
  }
  const h = headers as { get(name: string): string | null };
  const ms = h.get("retry-after-ms");
  if (ms) {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const sec = h.get("retry-after");
  if (sec) {
    const n = Number(sec);
    if (Number.isFinite(n) && n >= 0) return Math.ceil(n * 1000);
    const d = Date.parse(sec);
    if (Number.isFinite(d)) {
      const delta = d - Date.now();
      if (delta > 0) return delta;
    }
  }
  return null;
}

/**
 * Serialize a thrown value from a failed expert (or any SDK
 * call) into a JSON-safe object the runner writes to the
 * on-disk artifact.
 *
 * Handles three shapes:
 *   - The wrapped SDK Error from wrapSdkError (carries
 *     statusCode, errorContentType, errorBody, durationMs,
 *     raw, stackDetail, and the SDK's `headers`).
 *   - A plain Error (only message + name + stack).
 *   - A non-Error throw (string or arbitrary value, coerced).
 *
 * Truncation caps (body ≤ 2 KB, raw ≤ 4 KB) keep the artifact
 * bounded; a 1 MB+ raw SDK error string is rare but possible
 * (the streaming SDK sometimes embeds the full request body).
 *
 * BOOP-63.
 */
export function serializeExpertFailure(
  expertName: string,
  thrown: unknown,
): SerializedExpertFailure {
  const out: SerializedExpertFailure = {
    schema: "boop-expert-failure/v1",
    name: expertName,
    error: { message: "(unknown error)", name: "Error" },
  };
  // An Error (the wrapped SDK shape, or a plain Error) — pull
  // every known field off it. The `instanceof Error` check
  // matches both the wrapped SDK Error from wrapSdkError and
  // a plain Error thrown by third-party overrides.
  if (thrown instanceof Error) {
    out.error.message = thrown.message;
    out.error.name = thrown.name;
    const t = thrown as unknown as {
      statusCode?: unknown;
      contentType?: unknown;
      errorBody?: unknown;
      errorContentType?: unknown;
      durationMs?: unknown;
      raw?: unknown;
      stackDetail?: unknown;
      headers?: unknown;
      stack?: unknown;
    };
    if (typeof t.statusCode === "number") out.error.statusCode = t.statusCode;
    if (typeof t.contentType === "string") out.error.contentType = t.contentType;
    else if (typeof t.errorContentType === "string") {
      out.error.contentType = t.errorContentType;
    }
    if (typeof t.errorBody === "string") {
      out.error.body =
        t.errorBody.length > SERIALIZED_BODY_CAP
          ? t.errorBody.slice(0, SERIALIZED_BODY_CAP) + "...(truncated)"
          : t.errorBody;
    }
    if (typeof t.durationMs === "number") out.error.durationMs = t.durationMs;
    if (typeof t.raw === "string") {
      out.error.raw =
        t.raw.length > SERIALIZED_RAW_CAP
          ? t.raw.slice(0, SERIALIZED_RAW_CAP) + "...(truncated)"
          : t.raw;
    }
    if (typeof t.stackDetail === "string") out.error.stackDetail = t.stackDetail;
    else if (typeof t.stack === "string") {
      out.error.stackDetail = t.stack.split("\n").slice(0, 5).join("\n");
    }
    const retryAfter = parseRetryAfterMs(t.headers);
    if (retryAfter !== null) out.error.retryAfterMs = retryAfter;
  } else if (typeof thrown === "string") {
    out.error.message = thrown;
  } else if (thrown && typeof thrown === "object") {
    // Non-Error objects (e.g. `{ reason: ... }`). JSON is more
    // useful than String(x) which returns "[object Object]".
    try {
      const json = JSON.stringify(thrown);
      out.error.message =
        json && json.length > SERIALIZED_BODY_CAP
          ? json.slice(0, SERIALIZED_BODY_CAP) + "...(truncated)"
          : json;
    } catch {
      out.error.message = "[unserialisable object]";
    }
  } else if (thrown !== null && thrown !== undefined) {
    out.error.message = String(thrown);
  }
  return out;
}

/**
 * Pull the assistant text out of the SDK response.
 *
 * The OpenResponses API returns `output[]` with `message` items
 * whose `content[]` is an array of `{ type: "output_text", text }`
 * parts. The agent SDK concatenates them via `getText()` (which
 * `callOpenRouter` already consumes), so this helper exists for
 * tests that construct raw responses without calling `getText`.
 */
export function extractAssistantText(response: ChatResult | null | undefined): string {
  if (!response) return "";
  const output = response.output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== "object" || (item as { type?: string }).type !== "message") continue;
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          parts.push((part as { text: string }).text);
        }
      }
    }
    return parts.join("");
  }
  const message = (response as { choices?: Array<{ message?: { content?: unknown } }> })
    ?.choices?.[0]?.message;
  if (message && typeof message.content === "string") return message.content;
  if (message && Array.isArray(message.content)) {
    return message.content
      .map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
      .join("");
  }
  return "";
}

// re-export callModel so a future test seam can swap a fake for
// the SDK's exported function. The runner does not call this
// directly today; the export keeps the surface name around for
// backward compat with the pre-cutover tests.
export { callModel };

// BOOP-57: retry behavior moved into the SDK's RequestOptions.
// The pre-BOOP-57 manual loop (isRetryableStatus,
// computeBackoffMs, sleep) is deleted; the SDK's retry engine
// handles Retry-After, backoff with jitter, and elapsed-time
// bounding natively. See sdk.ts:275-326 for the new options
// shape.

/**
 * Resolve the OpenRouter Broadcast session id for a call.
 *
 * Exported because two clients share this rule — the chat path
 * (`callOpenRouter`) and the Decisions API client
 * (`decisions/client.ts`) — and the guard must not drift between
 * them: an empty string is absent, a null/undefined is absent, and
 * the value is capped at the 256 characters the Broadcast docs
 * allow. The cap counts code points, so a non-BMP character at
 * the boundary cannot leave a lone surrogate on the wire.
 *
 * The cut is silent: an over-long input returns its truncated
 * form rather than throwing, so a caller comparing input with
 * output must not assume the two are equal.
 */
export function broadcastSessionId(
  value: string | null | undefined,
): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  return [...value].slice(0, 256).join("");
}

/**
 * Pull the BoopPr app identity (HTTP-Referer, X-OpenRouter-Title,
 * X-OpenRouter-Categories) out of the env the runner Job was launched
 * with and shape it into the SDKOptions the @openrouter/sdk
 * constructor expects.
 *
 * Env-var keys (matched on the SDK side by `fillGlobals`):
 *   - OPENROUTER_HTTP_REFERER   → httpReferer
 *   - OPENROUTER_APP_TITLE      → appTitle
 *   - OPENROUTER_APP_CATEGORIES → appCategories
 *
 * Empty / unset values are dropped so a half-configured
 * cluster (e.g. one that overrode the title but not the
 * referer) does not ship a blank `X-OpenRouter-Title` header — the
 * SDK treats "" and undefined differently for these fields
 * (`encodeSimple` will still emit an empty HTTP-Referer
 * header, which OpenRouter flags as malformed in some
 * paths). Tests pass an `env` fixture to exercise the
 * forwarding behaviour without the SDK's env() memo
 * caching leaking across runs.
 */
export function buildAppIdentity(env: Record<string, string | undefined>): {
  httpReferer?: string;
  appTitle?: string;
  appCategories?: string;
} {
  const out: { httpReferer?: string; appTitle?: string; appCategories?: string } = {};
  if (typeof env.OPENROUTER_HTTP_REFERER === "string" && env.OPENROUTER_HTTP_REFERER !== "") {
    out.httpReferer = env.OPENROUTER_HTTP_REFERER;
  }
  if (typeof env.OPENROUTER_APP_TITLE === "string" && env.OPENROUTER_APP_TITLE !== "") {
    out.appTitle = env.OPENROUTER_APP_TITLE;
  }
  if (typeof env.OPENROUTER_APP_CATEGORIES === "string" && env.OPENROUTER_APP_CATEGORIES !== "") {
    out.appCategories = env.OPENROUTER_APP_CATEGORIES;
  }
  return out;
}

/**
 * Parse BOOP_OPENROUTER_PROVIDER_* env vars into the
 * `provider` field on `ResponsesRequest`. Mirrors
 * `config.ts` `parseProviderPreferences` but reads the env
 * directly — `callOpenRouter` is the runtime path and
 * receives the env as a `deps.env` fixture, not the
 * pre-built loadConfig return value.
 *
 * Returns null when every field is unset so the request
 * omits the `provider` key entirely (OpenRouter uses its
 * own default).
 *
 * BOOP-62.
 */
export function parseEnvProvider(
  env: Record<string, unknown>,
): ProviderPreferences | null {
  const csv = (v: unknown): string[] => {
    if (Array.isArray(v)) {
      return v.filter((s): s is string => typeof s === "string");
    }
    if (typeof v === "string" && v !== "") {
      return v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }
    return [];
  };
  const out: ProviderPreferences = {};
  const order = csv(env.BOOP_OPENROUTER_PROVIDER_ORDER);
  if (order.length > 0) out.order = order;
  const only = csv(env.BOOP_OPENROUTER_PROVIDER_ONLY);
  if (only.length > 0) out.only = only;
  const ignore = csv(env.BOOP_OPENROUTER_PROVIDER_IGNORE);
  if (ignore.length > 0) out.ignore = ignore;
  const quantizations = csv(env.BOOP_OPENROUTER_PROVIDER_QUANTIZATIONS);
  if (quantizations.length > 0) out.quantizations = quantizations;
  if (
    typeof env.BOOP_OPENROUTER_PROVIDER_SORT === "string" &&
    env.BOOP_OPENROUTER_PROVIDER_SORT !== ""
  ) {
    out.sort = env.BOOP_OPENROUTER_PROVIDER_SORT;
  }
  if (env.BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS === "true") {
    out.requireParameters = true;
  }
  if (env.BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION === "deny") {
    out.dataCollection = "deny";
  }
  return Object.keys(out).length === 0 ? null : out;
}
