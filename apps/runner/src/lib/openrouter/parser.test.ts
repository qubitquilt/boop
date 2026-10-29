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

test("parseReviewOutput parses 1 MB of marker-degenerate input without backtracking", () => {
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

test("parseReviewOutput parses 1 MB of stray triple-equals inside a partial block", () => {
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
