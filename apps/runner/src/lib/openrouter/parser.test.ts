import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReviewOutput } from "./parser.ts";

// The parser's three matchers were rewritten from regexes with lazy
// `[\s\S]*?` captures into linear marker scans (SonarQube
// typescript:S8786). These tests pin the contract the rewrite must
// keep — the canonical shape, the two recovery paths the 2026-08-28
// (#214) and stopWhen incidents added, and the refusal — and hold the
// linear-time promise with marker-degenerate input.

const BODY =
  "## TL;DR\n" +
  "Looks good overall. The diff is small, the change is well-scoped, and the " +
  "tests cover the new code shape. No blockers, one follow-up worth addressing " +
  "before the next change.\n\n" +
  "## Findings\n\n" +
  "| ID | Tier | File : Line | Summary |\n" +
  "|----|------|-------------|---------|\n" +
  "| F1 | 🟡 Follow-up | `src/x.ts:10` | nit on naming |\n";

test("parseReviewOutput reads the canonical block", () => {
  const out = [
    "TUI noise",
    "=== SUMMARY ===",
    BODY,
    "=== INLINE COMMENTS ===",
    "src/x.ts:10: heads up",
    "=== CONFIDENCE ===",
    "high",
    "=== END ===",
  ].join("\n");
  const r = parseReviewOutput(out);
  assert.equal(r.parseError, null);
  assert.match(r.summary, /## TL;DR/);
  assert.equal(r.confidence, "high");
  assert.deepEqual(r.inlineComments, [{ path: "src/x.ts", line: 10, body: "heads up" }]);
});

test("parseReviewOutput recovers the no-opener shape (2026-08-28 incident)", () => {
  const out = [
    "parseError: no structured block",
    "---",
    "",
    BODY,
    "=== INLINE COMMENTS ===",
    "src/x.ts:10: heads up",
    "=== CONFIDENCE ===",
    "medium",
    "=== END ===",
  ].join("\n");
  const r = parseReviewOutput(out);
  assert.equal(r.parseError, null, `parser rejected: ${r.parseError}`);
  assert.match(r.summary, /## TL;DR/);
  assert.doesNotMatch(r.summary, /parseError/);
  assert.equal(r.inlineComments.length, 1);
});

test("parseReviewOutput recovers the missing-END shape (stopWhen mid-tool-call)", () => {
  const out = [
    "=== SUMMARY ===",
    BODY,
    "=== INLINE COMMENTS ===",
    "src/x.ts:10: heads up",
    "=== CONFIDENCE ===",
    "high",
  ].join("\n");
  const r = parseReviewOutput(out);
  assert.equal(r.parseError, null, `parser rejected: ${r.parseError}`);
  assert.match(r.summary, /## TL;DR/);
  assert.equal(r.confidence, "high");
  assert.deepEqual(r.inlineComments, [{ path: "src/x.ts", line: 10, body: "heads up" }]);
});

test("parseReviewOutput tolerates a truncated closing marker on the missing-END path", () => {
  const out = [
    "=== SUMMARY ===",
    BODY,
    "=== INLINE COMMENTS ===",
    "src/x.ts:10: heads up",
    "=== CONFIDENCE ===",
    "high",
    "===",
  ].join("\n");
  const r = parseReviewOutput(out);
  assert.equal(r.parseError, null, `parser rejected: ${r.parseError}`);
  assert.equal(r.confidence, "high");
});

test("parseReviewOutput refuses output with no structured block", () => {
  const r = parseReviewOutput("the model went off-script entirely");
  assert.equal(r.summary, "");
  assert.equal(r.confidence, "low");
  assert.equal(r.parseError, "no structured block");
});

// --- legacy inline lines -------------------------------------------------
//
// The rewrite also replaced the two legacy inline-line regexes with a
// hand scan. These pin the refusal boundaries: a drift there silently
// drops posted inline comments.

function inlineCommentsOf(output: string) {
  return parseReviewOutput(
    [
      "=== SUMMARY ===",
      BODY,
      "=== INLINE COMMENTS ===",
      output,
      "=== CONFIDENCE ===",
      "high",
      "=== END ===",
    ].join("\n"),
  ).inlineComments;
}

test("legacy inline: reads the id form and the bare form", () => {
  assert.deepEqual(inlineCommentsOf("B1: src/a.ts:3: first\nsrc/b.ts:7: second"), [
    { path: "src/a.ts", line: 3, body: "first", narratorId: "B1" },
    { path: "src/b.ts", line: 7, body: "second" },
  ]);
});

test("legacy inline: drops a non-numeric line anchor", () => {
  assert.deepEqual(inlineCommentsOf("src/a.ts:x: not a number"), []);
});

test("legacy inline: drops a zero line anchor", () => {
  assert.deepEqual(inlineCommentsOf("src/a.ts:0: zero is the unanchorable sentinel"), []);
});

test("legacy inline: drops a line with no :digits: boundary", () => {
  assert.deepEqual(inlineCommentsOf("src/a.ts: just prose"), []);
});

test("legacy inline: drops a line with no space after the anchor", () => {
  // The grammar requires `:digits:` then whitespace before the body.
  assert.deepEqual(inlineCommentsOf("src/a.ts:12:no space"), []);
});

test("legacy inline: a path may contain a colon before the anchor", () => {
  // The first `:digits:` boundary after a whitespace-free path wins.
  assert.deepEqual(inlineCommentsOf("weird:path.ts:12: body"), [
    { path: "weird:path.ts", line: 12, body: "body" },
  ]);
});

test("parseReviewOutput parses 1 MB of marker-degenerate input without backtracking", { timeout: 30_000 }, () => {
  // The old strict matcher retried its summary cut at every `===` and
  // rescanned for INLINE COMMENTS each time: quadratic, so this input
  // hung the run until the Job deadline. Linear scans finish in
  // milliseconds; the generous bound only fails on a regression back
  // to super-linear work.
  const pathological = "=== SUMMARY ===\n" + "=== ".repeat(250_000); // ~1 MB
  const start = process.hrtime.bigint();
  const r = parseReviewOutput(pathological);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(r.parseError, "no structured block");
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});

test("parseReviewOutput parses CONFIDENCE-dense output with no END marker in linear time", { timeout: 30_000 }, () => {
  // Revert tripwire for readTail: the old tail scan re-searched for
  // END from every CONFIDENCE candidate, and with no END anywhere the
  // search ran to the end of the output each time — a measured 2.4 s
  // at 400 markers, growing ~5x per doubling. The scan finds the first
  // END once (here: never) and checks the candidates in one pass.
  // The missing-END recovery lands the block, as it always did.
  const dense =
    "=== SUMMARY ===\n" +
    BODY +
    "=== INLINE COMMENTS ===\n" +
    "src/x.ts:10: heads up\n" +
    "=== CONFIDENCE ===\n".repeat(50_000);
  const start = process.hrtime.bigint();
  const r = parseReviewOutput(dense);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(r.parseError, null);
  assert.equal(r.confidence, "medium");
  assert.deepEqual(r.inlineComments, [{ path: "src/x.ts", line: 10, body: "heads up" }]);
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});

test("parseReviewOutput recovers a no-opener review after a bare INLINE COMMENTS mention in prose", () => {
  // A prose sentence can name "INLINE COMMENTS" without a fence. The
  // old regex kept scanning for a well-formed marker; the recovery
  // must do the same instead of giving up at the bare mention.
  const out = [
    "The model wrote INLINE COMMENTS in prose here.",
    BODY,
    "=== INLINE COMMENTS ===",
    "src/x.ts:10: heads up",
    "=== CONFIDENCE ===",
    "medium",
    "=== END ===",
  ].join("\n");
  const r = parseReviewOutput(out);
  assert.equal(r.parseError, null, `parser rejected: ${r.parseError}`);
  assert.match(r.summary, /## TL;DR/);
  assert.match(r.summary, /INLINE COMMENTS in prose/);
  assert.deepEqual(r.inlineComments, [{ path: "src/x.ts", line: 10, body: "heads up" }]);
});

test("parseReviewOutput parses 1 MB of stray triple-equals inside a partial block", { timeout: 30_000 }, () => {
  // A real SUMMARY opener, a huge marker-dense body with no INLINE
  // COMMENTS: the old matcher rescanned the remainder from every
  // candidate cut.
  const pathological = "=== SUMMARY ===\n" + "=== x ===\n".repeat(100_000);
  const start = process.hrtime.bigint();
  const r = parseReviewOutput(pathological);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(r.parseError, "no structured block");
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});
