// Local prompt-token estimator.
//
// The OpenRouter Responses API returns `usage.inputTokens` after
// every call — that's the model's authoritative token count,
// used for billing and what gets logged in the post-call log
// line. Before the call lands, however, the runner has no way
// to know how big the prompt will be. This module fills that
// gap with a fast, deterministic BPE count using
// `gpt-tokenizer`.
//
// The estimate is approximate when the model is not in the
// gpt-tokenizer lookup table (DeepSeek, Anthropic, etc., which
// use their own vocabularies). For those models we fall back to
// the o200k_base encoding and document the drift in the log
// line. The estimate is still useful for triage — "is this
// prompt huge?" — even when it is off by 5-15%.
//
// BOOP-310: the pre-BOOP-310 module claimed to memoize the
// resolved encoder per model name via an ENCODER_CACHE Map
// and exposed an `encodeCounterForTest` seam to verify the
// cache fired. The cache was write-never (no production code
// ever called `.set()`), so the memoization described in the
// header comment did not exist — every call fell through to
// the o200k_base fallback path. The BPE encoder itself
// memoizes merge ranks inside `gpt-tokenizer`, so the
// cross-call cost is bounded by that library's own cache.
// The dead code is removed; tests no longer reference the
// seam.
//
// API:
//   - `estimatePromptTokens(text, model?)` returns the BPE
//     token count for `text`.
//   - `estimateInlineCommentTokens` is unused today but
//     reserved for a future per-inline budget check.
//   - `formatTokenEstimate(tokens, meta?)` produces the
//     "(~N tokens, o200k_base)" string the SDK wrapper logs.
import { encode } from "gpt-tokenizer";

type Encoder = (input: string) => number[];

// resolveEncoder picks the BPE encoding for the given model.
// gpt-tokenizer does not expose a model-name → encoding map;
// today every model resolves to o200k_base (the modern
// OpenAI default). The fallback is documented in the returned
// estimate so an operator can read the run log and know which
// tokenizer produced the count. For DeepSeek / Anthropic /
// Qwen / etc, this is an approximation — typically within
// 5-15% of the model's own tokenizer. The estimate is still
// useful for "is this prompt huge?" triage.
//
// BOOP-310: simplified — the per-model memoization is gone
// (was write-never dead code). The BPE encoder's internal
// caching handles the load cost.
function resolveEncoder(_model: string | null | undefined): {
  encoder: Encoder;
  encodingName: string;
  isExactMatch: boolean;
} {
  return {
    encoder: encode as unknown as Encoder,
    encodingName: "o200k_base",
    isExactMatch: false,
  };
}

// estimatePromptTokens returns the BPE token count for `text`
// using the o200k_base encoding. The function is intentionally
// synchronous (BPE encoding is a CPU op, not an I/O wait) so
// the SDK wrapper can log a pre-call estimate inline with the
// "sending completion" line.
//
// `model` is accepted for future routing (the plan is to
// ship a model-name → encoding map keyed by the gpt-tokenizer
// table once we have empirical counts from a handful of runs
// per model). For now `model` is unused beyond the cache key.
export function estimatePromptTokens(
  text: string,
  model?: string | null,
): number {
  if (!text) return 0;
  const { encoder } = resolveEncoder(model);
  try {
    return encoder(text).length;
  } catch {
    // The encoder can throw on inputs with surrogate pairs
    // the BPE tables don't cover (rare but possible). Fall
    // back to a byte-length heuristic so the runner still
    // gets a number to log. The byte heuristic is the same
    // /4 estimate most token dashboards use.
    return Math.ceil(text.length / 4);
  }
}

// estimatePromptTokensWithMeta is the same as
// `estimatePromptTokens` but returns the encoder name and
// exact-match flag too. The SDK wrapper uses the meta to
// surface "approximate" in the run log when the model isn't
// in the tokenizer table.
export function estimatePromptTokensWithMeta(
  text: string,
  model?: string | null,
): { tokens: number; encodingName: string; isExactMatch: boolean } {
  if (!text) {
    return { tokens: 0, encodingName: "o200k_base", isExactMatch: false };
  }
  const { encoder, encodingName, isExactMatch } = resolveEncoder(model);
  try {
    return {
      tokens: encoder(text).length,
      encodingName,
      isExactMatch,
    };
  } catch {
    return {
      tokens: Math.ceil(text.length / 4),
      encodingName: "byte-heuristic",
      isExactMatch: false,
    };
  }
}

// estimateInlineCommentTokens is reserved for the future
// per-inline budget check (a future boop feature flags an
// inline as "too verbose" when the comment would push the
// total past a per-PR token cap). Not used today; kept here
// so the call site can be a one-liner when the feature lands.
export function estimateInlineCommentTokens(
  path: string,
  body: string,
): number {
  return estimatePromptTokens(`${path}: ${body}`);
}

// formatTokenEstimate renders a token count for the run log.
// The "~" prefix is the operator's signal that the count is an
// approximation (o200k_base fallback). Exact-match counts
// (when we eventually ship model-specific encoding lookup)
// drop the prefix.
export function formatTokenEstimate(
  tokens: number,
  meta?: { isExactMatch: boolean; encodingName: string },
): string {
  const prefix = meta?.isExactMatch === false ? "~" : "";
  return `${prefix}${tokens.toLocaleString()} tokens${
    meta ? ` (${meta.encodingName})` : ""
  }`;
}