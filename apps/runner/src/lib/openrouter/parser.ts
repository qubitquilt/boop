// Output parser.
//
// Extracts the structured SUMMARY / INLINE COMMENTS / CONFIDENCE /
// END block from the narrator LLM's text. The "looks like review
// shape" sanity check rejects the observed non-review shapes
// (shell transcripts, raw error strings, tool-call hallucinations)
// so the runner refuses to post garbage instead of polluting the PR.
//
// Three recovery paths handle the observed failure shapes:
//
//   1. Strict match: SUMMARY + INLINE + CONFIDENCE + END markers
//      all present. Best path — lands the canonical shape.
//
//   2. No-opener recovery: the model forgot the "=== SUMMARY ==="
//      opener but emitted the body + INLINE COMMENTS / CONFIDENCE /
//      END markers. Treat everything before "=== INLINE COMMENTS ==="
//      as the summary, strip a leading "parseError: ..." / "---"
//      preamble, and let the shape guard decide. The 2026-08-28
//      qubitquilt/boop#214 incident: minimax/minimax-m3 emitted a
//      "parseError: no structured block" preamble then the review
//      body then the rest of the markers, with no opener. Without
//      this path the strict regex misses and the runner reports
//      "no structured block".
//
//   3. Missing-END recovery: the agent SDK's stopWhen fires
//      mid-tool-call and the model emits SUMMARY + INLINE +
//      CONFIDENCE but never reaches `=== END ===`. The strict
//      regex requires `=== END ===`; without this path the regex
//      misses. Anchor on `=== CONFIDENCE ===` so we know the model
//      got past the inline-comments section (a model that stopped
//      before CONFIDENCE has not produced a block worth recovering).
//
// If all three miss, the parser reports `no structured block` and
// the runner refuses to post anything.
//
//   4. Pre-matcher hallucination gate: when the model's entire
//      completion is a tool-call wrapper (DeepSeek's DSML,
//      Anthropic's tool_use, JSON-shaped function calls, etc.)
//      with no `=== SUMMARY ===` opener, none of the three
//      matchers fire and the parser falls through to "no
//      structured block". The pre-matcher gate short-circuits
//      the rejection with the specific hallucination reason so
//      the run log makes the failure mode obvious. The 2026-08-29
//      boop-214-v2-1 incident: deepseek-v4-7-flash emitted
//      `<｜DSML｜tool_calls>...<｜DSML｜invoke name="run_command">...`
//      as the entire completion; the strict regex found no
//      `=== SUMMARY ===`, no-opener recovery found no
//      `=== INLINE COMMENTS ===`, missing-end recovery found no
//      `=== CONFIDENCE ===`, and the runner reported
//      "no structured block" without ever surfacing "this was a
//      tool-call wrapper". The pre-matcher gate attaches the
//      specific reason on a rejection that previously looked
//      identical to a genuinely empty completion.

import type { Review } from "../../types.ts";

/**
 * parseReviewOutput extracts the structured SUMMARY / INLINE
 * COMMENTS / CONFIDENCE / END block from the assistant text.
 * Anything before "=== SUMMARY ===" is dropped. The INLINE
 * COMMENTS section is parsed one comment per line: a JSON object
 * (BOOP-438 — carries a verbatim `existing_code` snippet) or the
 * legacy `id: path:line: body` / `path:line: body` form. The
 * optional CONFIDENCE section is parsed as `high`, `medium`,
 * or `low`; missing or unrecognized values default to `medium` so
 * older models keep working.
 */
export function parseReviewOutput(output: string): Review {
  // _rawLlmOutput is always populated so the artifact
  // (and any future debug surface) can recover the
  // model's exact text. For successful parses this is a
  // whole-output debug breadcrumb; for failed parses it's
  // the only signal of what the model tried to emit.
  const baseFields = { _rawLlmOutput: output } as const;

  // Pre-matcher hallucination gate. When the model's entire
  // completion is a tool-call wrapper with no structured
  // block, the three matchers below all miss and the runner
  // reports a generic "no structured block". Surface the
  // specific hallucination reason here so the run log
  // distinguishes a tool-call wrapper from a genuinely
  // empty / mid-thought reply. The shape guard's
  // tool-call check covers the same patterns but only
  // runs when a block was extracted; this gate runs
  // before any match attempt and applies to the raw output.
  const hallucination = detectHallucinatedToolCall(output);
  if (hallucination) {
    return {
      summary: "",
      inlineComments: [],
      confidence: "low",
      parseError: hallucination,
      ...baseFields,
    };
  }

  const strict = matchStrictBlock(output);
  if (strict) {
    const summary = (strict.summary || "").trim();
    const shape = looksLikeReviewShape(summary);
    if (!shape.ok) {
      return {
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: shape.reason,
        ...baseFields,
      };
    }
    return finalizeReview(summary, strict.inlineBlock, strict.confidenceRaw, baseFields);
  }

  // Recovery 1: the model omitted the "=== SUMMARY ===" opener.
  // Treat everything before "=== INLINE COMMENTS ===" as the
  // summary body, strip a leading "parseError: ..." / "---"
  // preamble (the 2026-08-28 incident), and let the shape guard
  // decide whether to land it.
  const recovered = matchNoOpenerBlock(output);
  if (recovered) {
    const summary = stripRecoveryPreamble(recovered.summary);
    const shape = looksLikeReviewShape(summary);
    if (!shape.ok) {
      return {
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: shape.reason,
        ...baseFields,
      };
    }
    return finalizeReview(summary, recovered.inlineBlock, recovered.confidenceRaw, baseFields);
  }

  // Recovery 2: the agent SDK's stopWhen fires before the model
  // emits `=== END ===`. The block is otherwise well-formed
  // (SUMMARY + INLINE + CONFIDENCE all present). Land it. Anchor
  // on `=== CONFIDENCE ===` so we know the model got past the
  // inline-comments section.
  const missingEnd = matchMissingEndBlock(output);
  if (missingEnd) {
    const summary = (missingEnd.summary || "").trim();
    const shape = looksLikeReviewShape(summary);
    if (!shape.ok) {
      return {
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: shape.reason,
        ...baseFields,
      };
    }
    return finalizeReview(summary, missingEnd.inlineBlock, missingEnd.confidenceRaw, baseFields);
  }

  return {
    summary: "",
    inlineComments: [],
    confidence: "low",
    parseError: "no structured block",
    ...baseFields,
  };
}

function matchStrictBlock(output: string): {
  summary: string;
  inlineBlock: string;
  confidenceRaw: string;
} | null {
  const m = output.match(
    /===\s*SUMMARY\s*===\s*([\s\S]*?)\s*===[\s\S]*?INLINE COMMENTS\s*===\s*([\s\S]*?)\s*===\s*(?:CONFIDENCE\s*===\s*([\s\S]*?)\s*===\s*)?END\s*===/i,
  );
  if (!m) return null;
  return {
    summary: m[1] || "",
    inlineBlock: m[2] || "",
    confidenceRaw: m[3] || "",
  };
}

// matchNoOpenerBlock is the recovery path for the 2026-08-28
// incident: a model emitted a "parseError: ..." preamble + the
// review body + INLINE COMMENTS / CONFIDENCE / END markers with
// no "=== SUMMARY ===" opener. The strict regex rejects this; the
// recovery path treats everything before "=== INLINE COMMENTS ==="
// as the summary. The shape guard (`looksLikeReviewShape`) is
// what actually decides whether to land the recovered body, so a
// junk preamble still gets rejected.
function matchNoOpenerBlock(output: string): {
  summary: string;
  inlineBlock: string;
  confidenceRaw: string;
} | null {
  const m = output.match(
    /([\s\S]*?)\s*===\s*INLINE COMMENTS\s*===\s*([\s\S]*?)\s*===\s*(?:CONFIDENCE\s*===\s*([\s\S]*?)\s*===\s*)?END\s*===/i,
  );
  if (!m) return null;
  // Require at least one of the post-INLINE markers to be present,
  // otherwise this regex matches almost any text with "=== END ==="
  // anywhere in it.
  const hasConfidence = (m[3] || "").trim().length > 0;
  const hasInlineBlock = (m[2] || "").trim().length > 0;
  if (!hasConfidence && !hasInlineBlock) return null;
  return {
    summary: m[1] || "",
    inlineBlock: m[2] || "",
    confidenceRaw: m[3] || "",
  };
}

// matchMissingEndBlock is the recovery path for the agent SDK
// hitting stopWhen mid-tool-call. The model emits SUMMARY + INLINE
// + CONFIDENCE markers but never reaches `=== END ===` because the
// SDK intercepts with its final-response directive. Anchor on
// `=== CONFIDENCE ===` so we know the model got past the
// inline-comments section (a model that stopped before CONFIDENCE
// has not produced a block worth recovering — the SUMMARY may be a
// half-formed sentence).
function matchMissingEndBlock(output: string): {
  summary: string;
  inlineBlock: string;
  confidenceRaw: string;
} | null {
  const m = output.match(
    /===\s*SUMMARY\s*===\s*([\s\S]*?)\s*===[\s\S]*?INLINE COMMENTS\s*===\s*([\s\S]*?)\s*===\s*CONFIDENCE\s*===\s*([\s\S]*?)\s*={0,3}\s*$/i,
  );
  if (!m) return null;
  return {
    summary: m[1] || "",
    inlineBlock: m[2] || "",
    confidenceRaw: m[3] || "",
  };
}

// stripRecoveryPreamble trims the noise that some models emit before
// the actual review body when they forget the "=== SUMMARY ==="
// opener. The 2026-08-28 incident emitted
// "parseError: no structured block\n---\n" at the top of its
// completion; without this trim, that line ends up in the summary
// posted to the PR. Drop:
//   - leading blank lines
//   - a leading line that exactly matches the parser's own error
//     string ("parseError: <reason>")
//   - a leading "---" separator line
// The shape guard that runs after this trim is what stops a
// non-review body from being posted; the trim only removes noise
// we can identify unambiguously.
function stripRecoveryPreamble(body: string): string {
  let lines = body.split("\n");
  while (lines.length > 0 && lines[0]!.trim() === "") {
    lines.shift();
  }
  if (lines.length > 0 && /^parseError:\s+/.test(lines[0]!)) {
    lines.shift();
  }
  while (lines.length > 0 && lines[0]!.trim() === "") {
    lines.shift();
  }
  if (lines.length > 0 && lines[0]!.trim() === "---") {
    lines.shift();
  }
  while (lines.length > 0 && lines[0]!.trim() === "") {
    lines.shift();
  }
  return lines.join("\n").trim();
}

function finalizeReview(
  summary: string,
  inlineBlock: string,
  confidenceRaw: string,
  baseFields: { _rawLlmOutput: string },
): Review {
  const inlineComments: Review["inlineComments"] = [];
  for (const rawLine of inlineBlock.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    // Three accepted shapes:
    //   1. JSON object (BOOP-438, required going forward):
    //      `{"id":"B1","path":"a.ts","existing_code":"const x = 1","body":"..."}`
    //      The `existing_code` snippet is the anchor; `line` is
    //      optional and ignored when a snippet is present (the
    //      runner resolves the line from the snippet). `line: 0`
    //      is the sentinel for "not yet anchored / unanchorable".
    //   2. `id: path:line: body` — the pre-438 form; `id` is the
    //      finding ID from the Findings table (e.g., `B1`, `F2`,
    //      `O3`). Kept for back-compat with older models.
    //   3. `path:line: body`     — the oldest form.
    //
    // Shape #1 is tried first (a line starting with `{`); on a
    // JSON miss the two legacy regexes run. We keep `narratorId`
    // on every parsed row so the reconciler can match by id
    // first and fall back to position. `existingCode` is kept so
    // the narrate stage's resolver (`line_anchor.ts`) can anchor
    // the comment to the diff.
    const json = parseInlineJsonLine(line);
    if (json) {
      inlineComments.push(json);
      continue;
    }
    let refPath = "";
    let lineStr = "";
    let body = "";
    let narratorId: string | undefined;
    const idMatch = line.match(/^([A-Za-z]+\d+):\s+(\S+?):(\d+):\s+(.*)$/);
    if (idMatch) {
      narratorId = idMatch[1];
      refPath = idMatch[2] || "";
      lineStr = idMatch[3] || "";
      body = idMatch[4] || "";
    } else {
      const m = line.match(/^(\S+?):(\d+):\s+(.*)$/);
      if (!m) continue;
      refPath = m[1] || "";
      lineStr = m[2] || "";
      body = m[3] || "";
    }
    if (!refPath || !lineStr || body == null) continue;
    const lineNum = Number(lineStr);
    if (!Number.isInteger(lineNum) || lineNum < 1) continue;
    // Attach `narratorId` so the reconciler can match by id
    // first and fall back to position. The downstream
    // pipeline (inlinesStage, postInlineComments) reads only
    // path/line/body, so the extra field is invisible to
    // production but useful for the reconciler + audit.
    inlineComments.push({
      path: refPath,
      line: lineNum,
      body,
      ...(narratorId ? { narratorId } : {}),
    });
  }

  const confidence: Review["confidence"] = ["high", "medium", "low"].includes(
    confidenceRaw.trim().toLowerCase(),
  )
    ? (confidenceRaw.trim().toLowerCase() as Review["confidence"])
    : "medium";

  return { summary, inlineComments, confidence, parseError: null, ...baseFields };
}

// parseInlineJsonLine parses the BOOP-438 JSON inline shape:
//   {"id":"B1","path":"a.ts","existing_code":"const x = 1","body":"..."}
// `line` is optional and only honoured when no `existing_code` is
// present. Returns null on any shape mismatch so the caller falls
// through to the legacy regexes — a malformed JSON line must not kill
// the legacy line beside it. One object per line is the contract; a
// line that does not start and end with a brace is not JSON.
//
// `existing_code` / `existingCode` are both accepted because models
// drift between snake_case and camelCase; `body` is the comment prose.
// A wrapping backtick fence (`\`{...}\``) is stripped — some models
// fence a "one-liner".
function parseInlineJsonLine(raw: string): Review["inlineComments"][number] | null {
  let s = raw.trim();
  s = s.replace(/^`+/, "").replace(/`+$/, "").trim();
  // Absorb a stray markdown bullet (`- {...}` / `* {...}`); a model that
  // formats the list loses the comment otherwise.
  s = s.replace(/^[-*]\s+/, "").trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(s);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;
  const refPath = typeof o.path === "string" ? o.path.trim() : "";
  const body = typeof o.body === "string" ? o.body : "";
  if (!refPath || !body) return null;
  const rawSnippet =
    typeof o.existing_code === "string"
      ? o.existing_code
      : typeof o.existingCode === "string"
        ? o.existingCode
        : "";
  const existingCode = rawSnippet.trim() ? rawSnippet : undefined;
  // A snippet is the anchor; a model `line` is ignored when one
  // is present. With no snippet, `line` is the legacy anchor.
  const lineNum =
    !existingCode &&
    typeof o.line === "number" &&
    Number.isInteger(o.line) &&
    o.line >= 1
      ? o.line
      : 0;
  const narratorId =
    typeof o.id === "string" && o.id.trim() ? o.id.trim() : undefined;
  return {
    path: refPath,
    line: lineNum,
    body,
    ...(narratorId ? { narratorId } : {}),
    ...(existingCode ? { existingCode } : {}),
  };
}

// detectHallucinatedToolCall inspects the raw model output BEFORE
// any structured-block match. When the model's entire completion
// is a tool-call wrapper (DeepSeek's DSML, Anthropic's tool_use,
// the [TOOL_CALL] bracket form, or a JSON-shaped function call)
// with no `=== SUMMARY ===` opener, none of the three matchers
// below would fire. The pre-matcher gate surfaces the specific
// hallucination reason on a rejection that would otherwise look
// identical to "the model produced nothing" — same as the
// looksLikeReviewShape gate but applied to the raw output.
//
// Returns the parseError reason on detection, or null when the
// output doesn't look like a tool-call wrapper. The boop-214-v2-1
// incident: deepseek-v4-flash-0731 emitted the full DSML wrapper
// as its completion (234 bytes); without this gate the runner
// reported "no structured block" without ever naming the
// hallucination pattern.
function detectHallucinatedToolCall(output: string): string | null {
  if (!output) return null;
  // Same patterns the shape guard uses, applied to the raw
  // output so a tool-call-only completion is rejected before
  // any match attempt.
  if (/<[｜|]DSML[｜|]/i.test(output)) {
    return "tool-call hallucination: DeepSeek DSML wrapper";
  }
  if (/\[TOOL_CALL\]/i.test(output)) {
    return "tool-call hallucination: [TOOL_CALL] wrapper";
  }
  if (/<tool[_-]?use[\s>]/i.test(output)) {
    return "tool-call hallucination: <tool_use> wrapper";
  }
  if (/<\/?tool[_-]?call>/i.test(output)) {
    return "tool-call hallucination: <tool_call> wrapper";
  }
  if (
    /"name"\s*:\s*"[a-z_][a-z0-9_]*"\s*,\s*"arguments"\s*:/i.test(output) ||
    /"function"\s*:\s*\{\s*"name"\s*:\s*"[a-z_][a-z0-9_]*"\s*,\s*"arguments"/i.test(output)
  ) {
    return "tool-call hallucination: JSON function-call wrapper";
  }
  return null;
}

// looksLikeReviewShape is the structure sanity check applied to the
// SUMMARY body before the runner posts it. The LLM sometimes echoes
// patterns from the diff (a test fixture, a fake shell transcript,
// an error string, the build header) and the parser happily matches
// a `=== SUMMARY ===` wrapper around the echo. The shape check
// rejects the obvious garbage patterns so the runner can refuse to
// post instead of polluting the PR.
function looksLikeReviewShape(s: string): { ok: true } | { ok: false; reason: string } {
  if (!s) {
    return { ok: false, reason: "summary empty" };
  }
  if (/\\n"\s*\+\s*\n/.test(s) || /^\s*\+[ \t]+"/m.test(s)) {
    return { ok: false, reason: "JS string-concat echo" };
  }
  if (/^\s*\$ git /m.test(s) && !/^##/m.test(s)) {
    return { ok: false, reason: "shell transcript (no markdown heading)" };
  }
  if (/^\s*Error: /m.test(s) && !/^##/m.test(s)) {
    return { ok: false, reason: "raw error string (no markdown heading)" };
  }
  if (/^>\s*build\s*·/m.test(s) && !/^##/m.test(s)) {
    return { ok: false, reason: "build header (no markdown heading)" };
  }
  if (
    /"name"\s*:\s*"[a-z_][a-z0-9_]*"\s*,\s*"arguments"\s*:/i.test(s) ||
    /"function"\s*:\s*\{\s*"name"\s*:\s*"[a-z_][a-z0-9_]*"\s*,\s*"arguments"/i.test(s) ||
    /<tool[_-]?use[\s>]/i.test(s) ||
    /<\/?tool[_-]?call>/i.test(s) ||
    /\[TOOL_CALL\]/i.test(s) ||
    // DeepSeek's DSML tool-call markers. The model emits these
    // even when no tools are enabled in the SDK call (a 2026-08-29
    // boop-210-7 incident: deepseek-v4-flash-0731 emitted
    // `<｜DSML｜tool_calls>\n<｜DSML｜invoke name="run_command">` as
    // its entire completion, with no structured block). Without
    // matching these the parser accepts the body as a real
    // summary and the runner posts nonsense to the PR. The full
    // grapheme `｜` is U+FF5C; the regex matches it byte-wise.
    /<[｜|]DSML[｜|]/i.test(s)
  ) {
    return { ok: false, reason: "tool-call hallucination" };
  }
  if (s.length < 200) {
    return { ok: false, reason: "summary too short (< 200 bytes)" };
  }
  const hasHeading = /^##\s+(TL;DR|Findings|What this PR does well|Non-Issues)/m.test(s);
  const hasTable = /^\|.+\|.+\|/m.test(s);
  if (!hasHeading && !hasTable) {
    return { ok: false, reason: "no markdown heading or finding table" };
  }
  return { ok: true };
}
