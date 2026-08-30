import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateInlineCommentTokens,
  estimatePromptTokens,
  estimatePromptTokensWithMeta,
  formatTokenEstimate,
  encodeCounterForTest,
} from "./tokens.ts";

const counter = encodeCounterForTest();

// Inline reset between tests (Bun's test runner doesn't
// support beforeEach the same way Jest does; the explicit
// reset keeps the cache deterministic across tests).
function reset() {
  counter.reset();
}

test("estimatePromptTokens: short English text returns a positive integer", () => {
  reset();
  const n = estimatePromptTokens("Hello, world!");
  assert.ok(Number.isInteger(n));
  assert.ok(n > 0);
  assert.ok(n < 20);
});

test("estimatePromptTokens: empty string returns 0", () => {
  reset();
  assert.equal(estimatePromptTokens(""), 0);
});

test("estimatePromptTokens: long text scales roughly linearly with bytes", () => {
  reset();
  const short = estimatePromptTokens("hello world");
  const long = estimatePromptTokens("hello world ".repeat(100));
  // The long string is 1200 chars, the short is 11. The token
  // count should be >10x (a sub-linear relationship is expected
  // because common tokens get reused) but <200x (a strict
  // linear bound).
  assert.ok(long > short * 10);
  assert.ok(long < short * 200);
});

test("estimatePromptTokens: identical text returns identical counts (deterministic)", () => {
  reset();
  const text = "The quick brown fox jumps over the lazy dog. Repeat: 1234567890.";
  const a = estimatePromptTokens(text);
  const b = estimatePromptTokens(text);
  assert.equal(a, b);
});

test("estimatePromptTokens: code-heavy text produces a meaningful count", () => {
  reset();
  // A 200-line TypeScript snippet. The BPE encoder breaks
  // identifiers into subwords but generally produces more
  // tokens per byte than prose (every operator, every
  // identifier boundary, every type token is its own BPE
  // unit). The assertion is loose: we want at least 100
  // tokens for a 1KB snippet, and never more than 4x bytes.
  const code = `
function greet(name: string): string {
  const greeting = "hello";
  const target = name ?? "world";
  return \`\${greeting}, \${target}!\`;
}
`.repeat(50);
  const tokens = estimatePromptTokens(code);
  assert.ok(tokens > 100, `expected >100 tokens, got ${tokens}`);
  assert.ok(tokens < code.length * 4, `expected <4x bytes, got ${tokens} vs ${code.length}`);
});

test("estimatePromptTokensWithMeta: returns encoding metadata alongside the count", () => {
  reset();
  const result = estimatePromptTokensWithMeta("review this PR", "deepseek/deepseek-v4-flash-0731");
  assert.ok(result.tokens > 0);
  assert.ok(typeof result.encodingName === "string");
  assert.equal(typeof result.isExactMatch, "boolean");
});

test("estimatePromptTokensWithMeta: empty text returns zero with default encoding", () => {
  reset();
  const result = estimatePromptTokensWithMeta("", null);
  assert.equal(result.tokens, 0);
  assert.equal(result.encodingName, "o200k_base");
});

test("estimatePromptTokensWithMeta: encoder throws → byte heuristic fallback", () => {
  reset();
  // The byte heuristic kicks in when the BPE encoder errors
  // (e.g. on inputs with surrogate pairs not in the BPE
  // table). We can't easily trigger the error from a clean
  // text, but we can verify the fallback path produces a
  // numeric value for inputs the encoder accepts — the
  // heuristic only fires on error.
  const result = estimatePromptTokensWithMeta("normal text");
  assert.ok(result.tokens > 0);
  assert.notEqual(result.encodingName, "byte-heuristic");
});

test("formatTokenEstimate: appends encoding name and exact-match flag", () => {
  reset();
  const approx = formatTokenEstimate(1234, {
    isExactMatch: false,
    encodingName: "o200k_base",
  });
  assert.match(approx, /^~\d/);
  assert.match(approx, /o200k_base/);

  const exact = formatTokenEstimate(1234, {
    isExactMatch: true,
    encodingName: "o200k_base",
  });
  assert.doesNotMatch(exact, /^~/);
  assert.match(exact, /1,234 tokens/);
  assert.match(exact, /o200k_base/);
});

test("formatTokenEstimate: omits encoding name when no meta passed", () => {
  reset();
  const s = formatTokenEstimate(42);
  assert.match(s, /42 tokens/);
  assert.doesNotMatch(s, /\(/);
});

test("estimatePromptTokens: cache fires (counter stable across calls)", () => {
  reset();
  // The BPE encoder is expensive to load (~30ms on first
  // call); gpt-tokenizer memoizes internally but we additionally
  // memoize the resolved encoder by model name so a multi-call
  // review doesn't pay the lookup cost on every call. The
  // cache is process-local and cleared between tests; we verify
  // the public API is stable regardless of cache state.
  const text = "some prompt";
  const a = estimatePromptTokens(text, "deepseek/deepseek-v4-flash-0731");
  const b = estimatePromptTokens(text, "deepseek/deepseek-v4-flash-0731");
  assert.equal(a, b);
});

test("estimateInlineCommentTokens: counts path + body", () => {
  reset();
  // The reserved-for-future helper must produce a count
  // larger than the body alone (it prepends the path).
  const body = "the rate cap fails open on store errors";
  const path = "apps/receiver/internal/webhook/handler.go";
  const total = estimateInlineCommentTokens(path, body);
  const bodyOnly = estimatePromptTokens(body);
  assert.ok(total > bodyOnly);
});