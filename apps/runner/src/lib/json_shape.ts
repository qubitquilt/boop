// JSON shape helpers.
//
// Shared JSON-fence strip and parse-or-default used by every
// LLM response parser in the runner. The "looks like JSON"
// parsers (parseExpertResponse in experts.ts, parseReviewOutput
// in openrouter/parser.ts) all share the same JSON-fence shape;
// a future Claude 4.5 ` ```jsonc ` fence is one edit instead of
// one edit per call site.

/**
 * jsonFenceBody returns the body of a JSON code fence (``` or
 * ```json, ASCII-case-insensitive tag) or null when the text is not
 * one. `whole` requires the fence to span the entire input, with only
 * whitespace after the closing fence; otherwise the first fenced
 * block anywhere is returned (the prose-prefixed shape, boop-214-v2-11).
 *
 * Hand-scanned rather than matched: the old regexes sandwiched a lazy
 * `[\s\S]*?` between two `\s*` groups, which backtracks super-linearly
 * on whitespace-heavy input (SonarQube typescript:S8786). Here the
 * fences are found with indexOf and the body is sliced, so the work is
 * linear in the input length.
 */
export function jsonFenceBody(text: string, whole: boolean): string | null {
  const s = text ?? "";
  if (!s) return null;
  const open = whole ? (s.startsWith("```") ? 0 : -1) : s.indexOf("```");
  if (open < 0) return null;
  let bodyStart = open + 3;
  if (s.slice(bodyStart, bodyStart + 4).toLowerCase() === "json") bodyStart += 4;
  const close = whole ? s.lastIndexOf("```") : s.indexOf("```", bodyStart);
  if (close < bodyStart) return null;
  if (whole && s.slice(close + 3).trim() !== "") return null;
  return s.slice(bodyStart, close).trim();
}

/**
 * Strip a leading ` ```json ` (or ` ``` `) fence and a trailing
 * ` ``` ` from a string, returning the trimmed result. The LLM
 * is asked to return raw JSON but sometimes wraps it in a code
 * block; this helper normalises the wrap. The fence tags are
 * matched case-insensitively so ` ```JSON ` is also stripped.
 *
 * Also handles the "leading prose + fenced JSON" shape the
 * experts commonly emit: a paragraph of analysis followed by
 * a fenced JSON block. The pre-fix behaviour (boop-214-v2-11)
 * rejected this shape, the parse fell through to the
 * unparsed-fallback path, and the actual findings were lost.
 */
export function stripJsonFence(text: string | null | undefined): string {
  if (!text) return "";
  const s = String(text).trim();
  if (!s) return "";
  // Strategy 1: the text *starts* with a JSON fence and ends
  // with one. Pure-form wrap, what the original implementation
  // handled.
  const wholeFence = jsonFenceBody(s, true);
  if (wholeFence !== null) return wholeFence;
  // Strategy 2: prose-prefixed fenced block. The text contains
  // a ```json ... ``` block surrounded by other content
  // (analysis prose before, sometimes prose after). Extract
  // the inner of the first such block. Without this, an
  // expert that says "Based on my analysis, here are the
  // findings: ```json { ... } ```" parses as JSON failure
  // and the runner emits the unparsed-fallback finding with
  // the entire response as its body.
  const innerFence = jsonFenceBody(s, false);
  if (innerFence !== null) return innerFence;
  // Strategy 3: a bare JSON object or array sitting in prose.
  // Walk the string for the first `{` (object) or `[` (array)
  // and the matching closer, and return that span. Handles
  // "Here is the result: { \"findings\": [...] }" without a
  // fence.
  const objStart = s.indexOf("{");
  const arrStart = s.indexOf("[");
  let start = -1;
  let closer = "}";
  if (objStart >= 0 && (arrStart < 0 || objStart < arrStart)) {
    start = objStart;
    closer = "}";
  } else if (arrStart >= 0) {
    start = arrStart;
    closer = "]";
  }
  if (start >= 0) {
    const end = s.lastIndexOf(closer);
    if (end > start) {
      return s.slice(start, end + 1).trim();
    }
  }
  return s;
}

/**
 * Parse the JSON in `text`, returning `defaultValue` on any
 * failure. `text` is fence-stripped first via `stripJsonFence`.
 * Callers use this to default to a benign shape (e.g.
 * `{ findings: [] }`) when the LLM returns a non-JSON response.
 */
export function safeJsonParse<T>(text: string | null | undefined, defaultValue: T): T {
  const stripped = stripJsonFence(text);
  if (!stripped) return defaultValue;
  try {
    return JSON.parse(stripped) as T;
  } catch {
    return defaultValue;
  }
}
