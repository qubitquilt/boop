// Narrator orchestrator.
//
// runNarrator is the orchestrator over `prompt.ts
// buildBoopPrompt` + `sdk.ts callOpenRouter`. Returns
// { summary, inlineComments, confidence } plus a telemetry
// object and (when the model produces reasoning) the
// reasoning content array. Called by the narrate sub-stage
// in `../workflow.ts`; tests inject a stub via
// overrides.runNarrator.
//
// Reasoning capture:
//   When the narrator model has reasoning enabled
//   (deepseek-v4-flash-0731 with reasoning_effort>0, o1/o3,
//   claude with extended thinking), the OpenRouter Responses
//   API emits a separate `reasoning` output item alongside
//   the `message` items. The SDK captures these via
//   `getReasoningStream()` and `callOpenRouter` attaches the
//   chunks to `callResult.reasoning`. We forward that array
//   onto the returned `Review.reasoning` so the local-run
//   CLI can materialize it under `reasoning.md` in the
//   artifact (BOOP_DEBUG=1). Production runs attach the
//   count to telemetry but do not POST the content — the
//   reasoning text is operator audit material, not
//   dashboard material, and shipping kilobytes of model
//   reasoning per lens to the receiver would inflate
//   telemetry unnecessarily.

import { RUNNER_CALL_TIMEOUT_MS } from "../config.ts";
import { shortSha } from "../security.ts";
import { buildAgentTools } from "../tools.ts";
import { callOpenRouter } from "../llm/call.ts";
import { isAbortError } from "../llm/errors.ts";
import { buildBoopPrompt } from "./prompt.ts";
import { parseReviewOutput } from "./parser.ts";
import { buildTelemetry } from "./telemetry.ts";
import { stripOpenRouterPrefix } from "./telemetry.ts";
import { pickModel, pickTemperature } from "../agents_config.ts";
import { decideNarratorConfidence } from "../decisions/backstops.ts";
import type { Ctx, Deps, Review } from "../../types.ts";

export async function runNarrator(
  openrouterApiKey: string,
  ctx: Ctx,
  deps: Deps,
): Promise<Review> {
  const prompt = ctx.skipSkill
    ? `Reply with one sentence: confirm you can see the repo at ${deps.paths.repoDir} on head ${shortSha(ctx.prHeadSha)}.`
    : await buildBoopPrompt(ctx, deps);

  const model = (ctx.agentSettings ? pickModel(ctx.agentSettings, "narrator", ctx) : null)
    || stripOpenRouterPrefix(ctx.openrouterModel);
  if (!model) {
    throw new Error(
      "openrouter SDK path: OPENROUTER_MODEL is unset or empty",
    );
  }

  const narratorTemperature = ctx.agentSettings
    ? pickTemperature(ctx.agentSettings, "narrator")
    : null;

  const tools = buildAgentTools(ctx, deps);

  deps.log("narrator", "starting", {
    dir: deps.paths.repoDir,
    model,
    mode: ctx.skipSkill ? "minimal" : "full",
    path: "openrouter-agent",
    toolCount: Array.isArray(tools) ? tools.length : 0,
    temperature: typeof narratorTemperature === "number" ? narratorTemperature : null,
  });
  const callFn = deps.callOpenRouter || callOpenRouter;
  let callResult;
  let killed = false;
  let timeoutMs = 0;
  const startMs = Date.now();
  try {
    callResult = await callFn(prompt, {
      ...deps,
      model,
      stage: "narrate",
      tools,
      ...(typeof narratorTemperature === "number" ? { temperature: narratorTemperature } : {}),
    });
  } catch (err) {
    const elapsed = Date.now() - startMs;
    const isAbort = isAbortError(err);
    if (isAbort) {
      killed = true;
      timeoutMs = RUNNER_CALL_TIMEOUT_MS;
    }
    deps.errlog("narrator", "sdk call failed", {
      killed,
      timeoutMs,
      mode: "openrouter-agent",
      error: String(err instanceof Error ? err.message : err),
      errorName: err instanceof Error ? err.name : undefined,
      elapsedMs: elapsed,
    });
    if (killed) {
      throw new Error(`openrouter run exceeded ${RUNNER_CALL_TIMEOUT_MS / 60000}-min timeout`);
    }
    // Non-abort SDK errors (HTTP402 in-flight budget exhausted,
    // network failures, model refusal, etc.) — throw so the
    // workflow's narrateSubStage try/catch fires and the
    // partial-failure placeholder path synthesises a Review
    // from the experts' valid findings. Pre-fix the catch
    // below returned an empty Review with parseError set,
    // which the summaryGate then rejected, killing the run
    // before inlinesStage could post the findings to GitHub
    // (the boop-214-v2-6 incident). Throwing is the bridge
    // between "the SDK failed" and "the experts' findings
    // still ship to the author."
    throw err;
  }

  const parsed = parseReviewOutput(callResult.text);
  // BOOP-93: the confidence badge becomes a typed answer. The
  // decision lives HERE, not inside parseReviewOutput, so
  // `parser.ts` stays a pure function and the BOOP-72 polisher
  // (which re-parses its own draft directly) is untouched. The
  // regex read inside the parser remains the fallback: a missing
  // or under-threshold decision keeps today's value.
  const confidence = parsed.parseError
    ? parsed.confidence
    : await decideNarratorConfidence(parsed, ctx, deps);
  const review: Review = { ...parsed, confidence };
  const telemetry = buildTelemetry(callResult);

  // STE lint + polish happens in the dedicated
  // ste-lint-mechanical + ste-lint-polisher sub-stages of
  // the review sub-workflow (see lib/workflow.ts). The
  // narrator's job is to write good prose; the polisher
  // perfects it. Drift telemetry surfaces in the
  // ste-lint-mechanical stage log line and on the
  // dashboard's STE polish panel.

  // Parse-failure enrichment. A model that emits reasoning
  // content much larger than its visible summary is a distinct
  // failure mode from a genuinely ordinary parse failure. The
  // boop-214-v2-9 incident: minimax/minimax-m3 produced 23K
  // chars of reasoning and 92 bytes of stdout (250× ratio)
//   before stopping — the model decided it was done. The
//   boop-214-v2-10 incident: 8334 bytes of stdout wrapped in a
//   [TOOL_CALL] wrapper plus 29K chars of reasoning (3.5×
//   ratio) — the model ran out of output budget before
//   emitting the structured block. Both shapes are "reasoning
//   dominated" and both benefit from a parseError that names
//   the stdout/reasoning sizes so an operator can grep
//   run.jsonl for the specific incident rather than the
//   generic "no structured block".
//
// The signature is `reasoningLen >= 5000 && reasoningLen >=
// 2 * text.length` — generous enough to catch both the v2-9
//   mid-thought stop and the v2-10 output-budget exhaustion,
//   strict enough to skip a normal long-summary parse failure
//   where reasoning is comparable to the visible text. Any
//   ratio below 2× keeps the parser's original reason so the
//   augmentation stays a useful search hook instead of a
//   label that fires on every parse failure.
  if (review.parseError) {
    const text = callResult.text || "";
    const reasoningLen = Array.isArray(callResult.reasoning)
      ? callResult.reasoning.reduce((n, s) => n + s.length, 0)
      : 0;
    const reasoningDominated =
      reasoningLen >= 5000 && reasoningLen >= text.length * 2;
    if (reasoningDominated) {
      review.parseError = `narrator stopped mid-thought (${review.parseError}; stdout=${text.length} bytes, reasoning=${reasoningLen} chars)`;
    }
  }

  deps.log("narrator", "exit", {
    killed: false,
    timeoutMs: 0,
    mode: "openrouter-agent",
    model: callResult.model,
    stdoutBytes: callResult.text.length,
    // `tokens_in` is the model's authoritative count from
    // `usage.inputTokens`. `promptTokens` is the pre-call
    // BPE estimate (o200k_base, see tokens.ts). The two
    // numbers should be within 5-15% of each other for
    // OpenAI-family models; for non-OpenAI models
    // (DeepSeek, Anthropic, etc.) the estimate drifts more.
    // Operators chasing "did I just pay for a huge prompt?"
    // can read tokens_in; operators triaging "is this prompt
    // too big before the call lands?" read promptTokens.
    tokens_in: telemetry.inputTokens,
    tokens_out: telemetry.outputTokens,
    promptTokensEstimate: callResult.promptTokens,
    promptTokensEstimateDelta:
      typeof callResult.promptTokens === "number" &&
      telemetry.inputTokens > 0
        ? telemetry.inputTokens - callResult.promptTokens
        : null,
    cost_usd: telemetry.costUsd,
    step_count: telemetry.stepCount,
  });

  if (review.parseError) {
    deps.log("review", "summary_parse_failed", {
      reason: review.parseError,
      stdoutBytes: callResult.text.length,
      preview: callResult.text.slice(0, 200),
    });
  }

  return {
    ...review,
    telemetry,
    ...(Array.isArray(callResult.reasoning) && callResult.reasoning.length > 0
      ? { reasoning: callResult.reasoning }
      : {}),
  };
}
