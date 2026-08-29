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
//   - the narrator (orchestrator.ts runOpenCodeSkill) — tools enabled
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

import { OpenRouter, stepCountIs, callModel } from "@openrouter/agent";
import { OPENCODE_TIMEOUT_MS } from "../config.ts";
import { extractUsage } from "./usage.ts";
import { stampErrorContext } from "./telemetry.ts";
import { estimatePromptTokensWithMeta } from "./tokens.ts";
import type { CallDeps, CallResult, ChatResult, Ctx, ModelResult } from "../../types.ts";

// STEP_CAP is the default step cap when ctx doesn't carry
// one. The agent SDK uses stepCountIs(STEP_CAP) as the
// agent-loop bound — a model that doesn't reach a final
// response after STEP_CAP tool turns gets the response cut
// off. 10 is the historical default; Ctx.stepCap (sourced
// from BOOP_STEP_CAP) wins when supplied.
export const STEP_CAP = 10;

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
    timeoutMs = OPENCODE_TIMEOUT_MS,
    temperature,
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
    input: [{ role: "user", content: prompt }],
    ...(system ? { instructions: system } : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? { tools, stopWhen: stepCountIs(stepCap) as AnyTool }
      : {}),
    ...(typeof temperature === "number" && Number.isFinite(temperature)
      ? { temperature }
      : {}),
  };
  const options = { signal: controller.signal };

  try {
    const result: ModelResult = await callModelFn(request, options);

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
    try {
      text = await result.getText();
      response = await result.getResponse();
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
    try {
      if (typeof result.getToolCalls === "function") {
        const toolCalls = await result.getToolCalls();
        stepCount = (Array.isArray(toolCalls) ? toolCalls.length : 0) + 1;
      }
    } catch {
      // fall back to 1
    }

    const finishedAt = Date.now();
    return {
      text,
      usage: extractUsage(response),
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
