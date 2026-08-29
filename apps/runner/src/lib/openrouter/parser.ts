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

import type { Review } from "../../types.ts";

/**
 * parseReviewOutput extracts the structured SUMMARY / INLINE
 * COMMENTS / CONFIDENCE / END block from the assistant text.
 * Anything before "=== SUMMARY ===" is dropped. The INLINE
 * COMMENTS section is parsed as one "path:line: body" per line.
 * The optional CONFIDENCE section is parsed as `high`, `medium`,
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
    // Two accepted shapes (boop-210-5 contract):
    //   1. `path:line: body`     — legacy form
    //   2. `id: path:line: body` — required form going forward;
    //      `id` is the finding ID from the Findings table
    //      (e.g., `B1`, `F2`, `O3`). The runner uses the id to
    //      reconcile the inline with the table row, so the
    //      table's File : Line cell mirrors the inline's path:line
    //      (the author sees the inline on the diff).
    //
    // We accept both shapes for back-compat with older models
    // that haven't been re-prompted, but the SKILL.md mandates
    // shape #2 — see `What goes in INLINE COMMENTS`. Future
    // runs after a fresh model update should drop shape #1
    // and emit only `id: path:line: body`.
    //
    // The regex tries shape #2 first (id-prefixed); on miss
    // it tries shape #1. We do not carry the id onto the
    // parsed comment (the table has it), but we keep the
    // findingId field on each parsed row for the reconciler
    // to consume via inlineComments.find by path:line.
    let refPath = "";
    let lineStr = "";
    let body = "";
    let findingId: string | undefined;
    const idMatch = line.match(/^([A-Za-z]+\d+):\s+(\S+?):(\d+):\s+(.*)$/);
    if (idMatch) {
      findingId = idMatch[1];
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
    // Attach `findingId` so the reconciler can match by id
    // first and fall back to position. The downstream
    // pipeline (inlinesStage, postInlineComments) reads only
    // path/line/body, so the extra field is invisible to
    // production but useful for the reconciler + audit.
    inlineComments.push({
      path: refPath,
      line: lineNum,
      body,
      ...(findingId ? { findingId } : {}),
    });
  }

  const confidence: Review["confidence"] = ["high", "medium", "low"].includes(
    confidenceRaw.trim().toLowerCase(),
  )
    ? (confidenceRaw.trim().toLowerCase() as Review["confidence"])
    : "medium";

  return { summary, inlineComments, confidence, parseError: null, ...baseFields };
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
