// Review prompt + parser shim.
//
// RF-001 split: this file used to own five concerns — SDK call
// wrapper, usage mapper, telemetry factory, prompt builder, and
// narrator orchestrator. The model call now lives in `./llm/` (the
// OpenCode host), the OpenRouter request shape is gone, and the
// prompt/parser/orchestrator stay under `./openrouter/`.
//
// New code should import from the focused module directly:
//   - `./llm/call.ts`               callAgent, STEP_CAP
//   - `./llm/errors.ts`             isPermanent402, serializeExpertFailure
//   - `./openrouter/usage.ts`       extractUsage
//   - `./openrouter/telemetry.ts`   buildTelemetry, emptyTelemetry, stripOpenRouterPrefix
//   - `./openrouter/prompt.ts`      buildBoopPrompt
//   - `./openrouter/parser.ts`      parseReviewOutput
//   - `./openrouter/orchestrator.ts` runNarrator
//   - `./openrouter/read.ts`        readWithRetry

export {
  STEP_CAP,
  callAgent,
  // Legacy name kept for the stage call sites; the backend is OpenCode.
  callAgent as callOpenRouter,
} from "./llm/call.ts";
export {
  isPermanent402,
  rethrowIfPermanent402,
  serializeExpertFailure,
  type SerializedExpertFailure,
} from "./llm/errors.ts";
export { extractUsage, extractAggregateUsage } from "./openrouter/usage.ts";
export {
  buildTelemetry,
  emptyTelemetry,
  stripOpenRouterPrefix,
} from "./openrouter/telemetry.ts";
export { buildBoopPrompt } from "./openrouter/prompt.ts";
export { parseReviewOutput } from "./openrouter/parser.ts";
export { runNarrator } from "./openrouter/orchestrator.ts";
export { readWithRetry } from "./openrouter/read.ts";
