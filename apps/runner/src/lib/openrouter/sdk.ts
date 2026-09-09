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
//   `CallResult.reasoning` so downstream consumers (the
//   artifact writer) can surface them when BOOP_DEBUG=1. The
//   stream is consumed concurrently with `getText()` so the
//   capture does not extend wall time — the SDK already paid
//   for the network round-trip. Models that do not produce
//   reasoning produce an empty array.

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
  DEFAULT_OPENROUTER_MAX_RETRIES,
  DEFAULT_OPENROUTER_RETRY_BACKOFF_MIN_MS,
  DEFAULT_OPENROUTER_RETRY_BACKOFF_MAX_MS,
} from "../config.ts";
import { extractUsage, extractAggregateUsage, type AggregateUsage } from "./usage.ts";
import { stampErrorContext } from "./telemetry.ts";
import { estimatePromptTokensWithMeta } from "./tokens.ts";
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
    AbortControllerCtor = globalThis.AbortController,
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
    // BOOP-312: model fallback array. OpenRouter tries each
    // entry in order on error / moderation / rate-limit /
    // downtime before surfacing the failure. Both `model` and
    // `models` are valid on `ResponsesRequest`; we forward
    // `models` when present and leave `model` as the primary.
    models,
    // BOOP-312: provider-routing preferences. Forwarded
    // verbatim — OpenRouter applies them at routing time.
    provider,
    log = () => {},
    errlog = () => {},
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

  // BOOP-312: env-driven routing defaults. The runner-wide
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

  // App identity sent on every outbound OpenRouter call as the
  // HTTP-Referer / X-Title / X-App-Categories headers (the
  // @openrouter/sdk maps `httpReferer` / `appTitle` /
  // `appCategories` onto those). All three are optional in
  // SDKOptions; explicit values win over the OPENROUTER_*
  // env-var fallbacks inside `fillGlobals`. The values come
  // from the Job container env (forwarded by the receiver's
  // jobbuilder from the receiver's own env, which the chart
  // pins). Empty strings are dropped via `Object.fromEntries`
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

  const controller = new AbortControllerCtor();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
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

  const request = {
    model,
    // BOOP-312: only set `models` when there is more than one
    // entry — a single-entry array is equivalent to `model`
    // and just adds bytes. The fallback chain after the primary.
    ...(Array.isArray(resolvedModels) && resolvedModels.length > 1
      ? { models: resolvedModels }
      : {}),
    // BOOP-312: provider-routing preferences (order / only /
    // ignore / quantizations / sort / maxPrice / etc). Resolved
    // from deps.provider, then from BOOP_OPENROUTER_PROVIDER_*
    // env vars parsed by parseEnvProvider below.
    ...(resolvedProvider ? { provider: resolvedProvider } : {}),
    input: [{ role: "user", content: prompt }],
    ...(system ? { instructions: system } : {}),
    // Q3 2026: cap the per-call output budget. The 2026-08-29
    // boop-214 incident cascade had OpenRouter returning 402
    // in_flight_budget_exhausted for a 65k request against a
    // 31k budget. The SDK takes `maxOutputTokens` on the
    // top-level request (the older `max_tokens` snake_case
    // alias is normalised by OpenRouter — sending both was
    // belt-and-suspenders against a pre-0.9 SDK validation
    // gap that no longer exists).
    ...(typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? { maxOutputTokens }
      : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? {
          tools,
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
  };
  const options = { signal: controller.signal };

  try {
    // Q3 2026: Retry-After-aware retry loop. The SDK already
    // retries internally on 5xx (via @openrouter/sdk's retries.js),
    // but it does NOT retry on 402 (in_flight_budget_exhausted)
    // or 429. Those are the exact status codes the 2026-08-29
    // boop-214 incident cascade produced, so we layer our own
    // loop here. The loop is bounded by `maxRetries` (default 3,
    // giving 4 total attempts) and the call's `timeoutMs` budget
    // (each attempt gets its own AbortController so a retry
    // doesn't inherit a stale timeout from the previous attempt).
    //
    // Backoff: respect the server's `Retry-After` header when
    // present (OpenRouter returns it on 402 with values like 120
    // seconds). When absent, fall back to exponential backoff
    // with ±25% jitter, clamped to [backoffMinMs, backoffMaxMs].
    const maxRetries = typeof deps.maxRetries === "number" && Number.isFinite(deps.maxRetries)
      ? Math.max(0, deps.maxRetries)
      : DEFAULT_OPENROUTER_MAX_RETRIES;
    const backoffMin = typeof deps.retryBackoffMinMs === "number" && Number.isFinite(deps.retryBackoffMinMs)
      ? Math.max(0, deps.retryBackoffMinMs)
      : DEFAULT_OPENROUTER_RETRY_BACKOFF_MIN_MS;
    const backoffMax = typeof deps.retryBackoffMaxMs === "number" && Number.isFinite(deps.retryBackoffMaxMs)
      ? Math.max(backoffMin, deps.retryBackoffMaxMs)
      : DEFAULT_OPENROUTER_RETRY_BACKOFF_MAX_MS;

    let result: ModelResult;
    let attempt = 0;
    let lastErr: unknown = null;
    while (true) {
      try {
        result = await callModelFn(request, options);
        break;
      } catch (err) {
        lastErr = err;
        const retryable = isRetryableStatus(err);
        if (!retryable.retryable || attempt >= maxRetries) {
          // Non-retryable OR attempts exhausted. Wrap the
          // error so the caller sees the SDK's diagnostic
          // fields in the standard
          // "OpenRouter completion failed (<status>): <msg>"
          // shape (same shape getText/getResponse failures
          // use). Without this wrap, a 402 from callModel
          // surfaces as a raw PaymentRequiredResponseError
          // and the orchestrator's log line loses the
          // status-code context.
          throw wrapSdkError(err, startedAt);
        }
        // Compute the wait. Prefer Retry-After (the server
        // knows its in-flight budget better than we do); fall
        // back to exponential backoff + jitter.
        const waitMs = computeBackoffMs(retryable.retryAfterMs, attempt, backoffMin, backoffMax);
        log("openrouter", "retry-after backoff", {
          attempt: attempt + 1,
          maxRetries,
          status: retryable.status,
          retryAfterMs: retryable.retryAfterMs,
          waitMs,
          err: String((err as { message?: unknown })?.message ?? err),
        });
        await sleep(waitMs, controller.signal);
        attempt++;
      }
    }

    // Drain the reasoning stream concurrently with text + response.
    // The SDK populates `getReasoningStream()` from the same
    // event buffer as `getText()` / `getResponse()`, so reading
    // the stream here does not block on a separate network call
    // — the events were already buffered by the time `callModel`
    // resolved. We capture into an array so the caller can ship
    // it to the artifact or the run log without re-iterating.
    // The `as unknown as ...` cast is needed because the SDK
    // type does not yet expose `getReasoningStream()` on
    // `ModelResult` (the runtime has it; the .d.ts lags).
    const reasoning: string[] = [];
    const r = result as unknown as {
      getReasoningStream?: () => AsyncIterableIterator<string>;
    };
    try {
      if (typeof r.getReasoningStream === "function") {
        for await (const delta of r.getReasoningStream()) {
          if (typeof delta === "string" && delta.length > 0) {
            reasoning.push(delta);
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
    // BOOP-306: consume `getUsage()` (aggregate across every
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
      if (err && typeof err === "object" && "name" in err && (err as { name: string }).name === "AbortError") {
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

    if (!text) {
      throw new Error("OpenRouter completion returned no assistant text");
    }

    // The reasoning stream drained before/during getText(); log a
    // summary line so an operator scanning the run log sees the
    // reasoning count without opening the artifact. The full
    // content is captured into CallResult.reasoning and shipped
    // to the artifact under BOOP_DEBUG=1 (the artifact writer
    // decides whether to materialize it).
    if (reasoning.length > 0) {
      log("openrouter", "reasoning captured", {
        chunks: reasoning.length,
        chars: reasoning.reduce((n, s) => n + s.length, 0),
      });
    }

    let stepCount = 1;
    // BOOP-306: prefer the aggregate's true model-call count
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
    // BOOP-306: merge aggregate totals + per-round detail.
    // When `getUsage()` returns a non-null aggregate, the totals
    // (tokens/cost) come from the aggregate so the dashboard sees
    // every turn's spend, not just the last. When the aggregate
    // is null (older SDK, future regression), fall back to the
    // per-round response — preserves pre-BOOP-306 behavior.
    const perRound = extractUsage(response);
    const usage: import("../../types.ts").UsageLike = aggregate
      ? {
          ...perRound,
          // Aggregate totals override per-round totals.
          ...extractAggregateUsage(aggregate),
        }
      : perRound;
    return {
      text,
      usage,
      model: response?.model || model,
      requestId: typeof response?.id === "string" ? response.id : undefined,
      durationMs: finishedAt - startedAt,
      stepCount,
      promptTokens: totalPromptTokens,
      ...(reasoning.length > 0 ? { reasoning } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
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

// --- Retry helpers -------------------------------------------------------
//
// isRetryableStatus: classify a thrown error into a retryable
// signal + the Retry-After hint (if any). OpenRouter sends
// Retry-After on 402 (in_flight_budget_exhausted) and 429;
// we also retry 5xx transient errors. The SDK attaches `headers`
// (a real Headers object) to its PaymentRequiredResponseError,
// TooManyRequestsResponseError, and OpenRouterError base class.
//
// The shape is intentionally narrow — only status + retryAfterMs.
// The caller logs the rest.
function isRetryableStatus(err: unknown): {
  retryable: boolean;
  status: number | null;
  retryAfterMs: number | null;
} {
  if (!err || typeof err !== "object") {
    return { retryable: false, status: null, retryAfterMs: null };
  }
  const e = err as {
    statusCode?: number;
    status?: number;
    headers?: Headers;
  };
  const status = typeof e.statusCode === "number"
    ? e.statusCode
    : typeof e.status === "number"
      ? e.status
      : null;
  if (status === null) {
    return { retryable: false, status: null, retryAfterMs: null };
  }
  // 402 (Payment Required) and 429 (Too Many Requests) are
  // the codes the OpenRouter budget-exhausted pattern
  // produces. 5xx is the standard transient server error
  // range. The SDK's own retry layer already handles 5xx;
  // we layer ours on top to ensure consistency across the
  // whole 5xx family.
  const retryable = status === 402 || status === 429 || (status >= 500 && status < 600);
  if (!retryable) {
    return { retryable: false, status, retryAfterMs: null };
  }
  // Retry-After is per RFC 7231 §7.1.3: either a number of
  // seconds OR an HTTP-date. OpenRouter sends seconds.
  // `retry-after-ms` is the unofficial variant the SDK
  // recognises in retries.js; we honour it too.
  const headers = e.headers;
  let retryAfterMs: number | null = null;
  if (headers && typeof headers.get === "function") {
    const msHeader = headers.get("retry-after-ms");
    if (msHeader) {
      const parsed = Number(msHeader);
      if (Number.isFinite(parsed) && parsed >= 0) retryAfterMs = parsed;
    }
    if (retryAfterMs === null) {
      const secHeader = headers.get("retry-after");
      if (secHeader) {
        const parsedSec = Number(secHeader);
        if (Number.isFinite(parsedSec) && parsedSec >= 0) {
          retryAfterMs = Math.ceil(parsedSec * 1000);
        } else {
          const parsedDate = Date.parse(secHeader);
          if (Number.isFinite(parsedDate)) {
            const delta = parsedDate - Date.now();
            if (delta > 0) retryAfterMs = delta;
          }
        }
      }
    }
  }
  return { retryable: true, status, retryAfterMs };
}

// computeBackoffMs: prefer server-supplied Retry-After; fall
// back to exponential backoff (base * 2^attempt) clamped to
// [backoffMinMs, backoffMaxMs], with ±25% jitter so concurrent
// calls don't synchronise.
//
// Server-supplied Retry-After values are honoured verbatim
// (only floored to backoffMinMs). Clamping to backoffMaxMs
// wastes the server's retry budget — the server likely
// returns 429 again on the premature retry, consuming
// another attempt before the wait would have succeeded.
// Only the exponential fallback is clamped to backoffMaxMs.
function computeBackoffMs(
  retryAfterMs: number | null,
  attempt: number,
  backoffMinMs: number,
  backoffMaxMs: number,
): number {
  if (retryAfterMs !== null && retryAfterMs > 0) {
    return Math.max(retryAfterMs, backoffMinMs);
  }
  const base = 1000;
  const exp = base * Math.pow(2, Math.min(attempt, 6));
  const jitter = 1 + (Math.random() * 0.5 - 0.25);
  return clamp(Math.floor(exp * jitter), backoffMinMs, backoffMaxMs);
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

// sleep: shared with deps.sleep when available, but the
// retry path needs its own — the call's outer AbortController
// might be aborted between attempts. Abort-aware: if the
// controller is already aborted, resolve immediately and
// let the next loop iteration throw on the awaited
// callModel. Without this guard, a sleep in flight when the
// timeout fires runs to completion before the next attempt
// sees the aborted signal — the call's wall time can exceed
// timeoutMs by up to backoffMaxMs.
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Pull the BoopPr app identity (HTTP-Referer, X-Title,
 * X-App-Categories) out of the env the runner Job was launched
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
 * referer) does not ship a blank `X-Title` header — the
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
 * BOOP-312.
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
