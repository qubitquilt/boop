import { test } from "node:test";
import assert from "node:assert/strict";
import { stripJsonFence, safeJsonParse } from "./json_shape.ts";

// --- stripJsonFence -----------------------------------------------------
//
// The fence strip is the runner's first defence against a model
// that wraps its JSON output in a markdown code block. The
// pre-fix implementation only handled a pure-form fence that
// occupied the entire response (boop-214-v2-11: experts on
// qubitquilt/boop#214 wrapped their JSON in "Based on my
// analysis, here are the findings: ```json { ... } ```" and the
// runner rejected the whole thing as "unparsed"). The post-fix
// strip falls through three strategies: pure-form, prose-prefixed
// fenced block, and bare JSON object/array sitting in prose.

test("stripJsonFence: pure-form fence (the original behaviour)", () => {
  const input = '```json\n{"findings":[]}\n```';
  assert.equal(stripJsonFence(input), '{"findings":[]}');
});

test("stripJsonFence: pure-form fence with ``` (no language tag)", () => {
  const input = '```\n{"findings":[]}\n```';
  assert.equal(stripJsonFence(input), '{"findings":[]}');
});

test("stripJsonFence: pure-form fence with case-insensitive JSON tag", () => {
  const input = '```JSON\n{"findings":[]}\n```';
  assert.equal(stripJsonFence(input), '{"findings":[]}');
});

test("stripJsonFence: prose-prefixed fenced block (boop-214-v2-11 shape)", () => {
  // The expert's actual v2-11 output. Pre-fix this returned the
  // entire input unchanged and parseExpertResponse fell through
  // to the unparsed-fallback path, silently dropping the real
  // findings.
  const input =
    'Based on my analysis, here are my findings:\n\n' +
    '```json\n' +
    '{\n  "findings": [\n    { "id": "F-1", "severity": "follow-up", "title": "x", "body": "y", "path": "a.ts", "line": 1 }\n  ]\n}\n' +
    '```';
  const stripped = stripJsonFence(input);
  // The inner JSON is parseable; we should NOT be left with the
  // original prose prefix.
  assert.match(stripped, /^\{/);
  assert.match(stripped, /\}$/);
  assert.doesNotMatch(stripped, /Based on my analysis/);
});

test("stripJsonFence: prose-prefixed fenced block followed by trailing prose", () => {
  const input =
    'Here is my analysis:\n\n' +
    '```json\n' +
    '{"findings":[]}\n' +
    '```\n\n' +
    'Let me know if you need anything else.';
  const stripped = stripJsonFence(input);
  assert.equal(stripped, '{"findings":[]}');
});

test("stripJsonFence: bare JSON object sitting in prose (no fence)", () => {
  const input = 'Here is the result: {"findings":[]}';
  const stripped = stripJsonFence(input);
  assert.equal(stripped, '{"findings":[]}');
});

test("stripJsonFence: bare JSON array sitting in prose (no fence)", () => {
  const input = 'The list: [1, 2, 3]';
  const stripped = stripJsonFence(input);
  assert.equal(stripped, '[1, 2, 3]');
});

test("stripJsonFence: object before array — prefer the earlier opener", () => {
  const input = 'First: {"a": 1} Then: [1, 2]';
  const stripped = stripJsonFence(input);
  // The object starts at index 7, the array at index 23; the
  // strategy picks whichever opener appears first and uses its
  // matching closer from the right.
  assert.equal(stripped, '{"a": 1}');
});

test("stripJsonFence: empty / null input returns empty string", () => {
  assert.equal(stripJsonFence(""), "");
  assert.equal(stripJsonFence(null), "");
  assert.equal(stripJsonFence(undefined), "");
  assert.equal(stripJsonFence("   "), "");
});

test("stripJsonFence: text with no JSON and no fence returns the text unchanged", () => {
  const input = "this is just plain text with no json";
  assert.equal(stripJsonFence(input), input);
});

// --- safeJsonParse ------------------------------------------------------

test("safeJsonParse: parses a pure-form fenced JSON object", () => {
  const input = '```json\n{"k":"v","n":1}\n```';
  assert.deepEqual(safeJsonParse(input, null), { k: "v", n: 1 });
});

test("safeJsonParse: parses a prose-prefixed fenced JSON object (boop-214-v2-11)", () => {
  const input =
    'Based on my analysis, here are my findings:\n\n' +
    '```json\n' +
    '{\n  "findings": [\n    { "id": "F-1", "severity": "follow-up", "title": "x", "body": "y", "path": "a.ts", "line": 1 }\n  ]\n}\n' +
    '```';
  const parsed = safeJsonParse<{ findings: Array<{ id: string }> } | null>(input, null);
  assert.ok(parsed, "expected the prose-prefixed fence to parse");
  assert.equal(parsed!.findings.length, 1);
  assert.equal(parsed!.findings[0].id, "F-1");
});

test("safeJsonParse: parses a bare JSON object in prose", () => {
  const input = 'Result: {"findings": [{"id": "B-1"}]}';
  const parsed = safeJsonParse<{ findings: Array<{ id: string }> } | null>(input, null);
  assert.ok(parsed);
  assert.equal(parsed!.findings[0].id, "B-1");
});

test("safeJsonParse: returns defaultValue on invalid JSON", () => {
  const input = "not json at all, just prose";
  const fallback = { findings: [] };
  assert.equal(safeJsonParse(input, fallback), fallback);
});

test("safeJsonParse: returns defaultValue on null / empty input", () => {
  const fallback = { findings: [] };
  assert.equal(safeJsonParse(null, fallback), fallback);
  assert.equal(safeJsonParse(undefined, fallback), fallback);
  assert.equal(safeJsonParse("", fallback), fallback);
});

// --- linear fence parsing ----------------------------------------------
//
// The fence strip used to be `\s*([\s\S]*?)\s*` sandwiches, which
// backtrack super-linearly on whitespace-heavy input (SonarQube
// typescript:S8786). These pin the parse and the linear-time promise.

test("stripJsonFence: whole fence with a json tag", () => {
  assert.equal(stripJsonFence('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripJsonFence("```JSON\n[]\n```"), "[]");
  assert.equal(stripJsonFence("```\n{}\n```"), "{}");
});

test("stripJsonFence: prose-prefixed fence takes the first block", () => {
  assert.equal(
    stripJsonFence('Based on my analysis: ```json\n{"a":1}\n``` trailing prose'),
    '{"a":1}',
  );
});

test("stripJsonFence: a whole fence with trailing prose falls back to the inner block", () => {
  assert.equal(stripJsonFence('```json\n{}\n```\nmore'), "{}");
});

test("stripJsonFence: an empty fence yields an empty body", () => {
  assert.equal(stripJsonFence("``````"), "");
});

test("stripJsonFence: an unterminated fence with a long whitespace tail stays linear", { timeout: 30_000 }, () => {
  // This is the revert tripwire: the old `^```(?:json)?\s*([\s\S]*?)\s*```\s*$`
  // regex retried its lazy capture at every position of the trailing
  // whitespace run and measured 4.9 s on 32 KB of this shape
  // (quadratic), so reverting fails this test. The scan answers with
  // two indexOf calls.
  const pathological = "```json a" + " ".repeat(262_144);
  const start = process.hrtime.bigint();
  const body = stripJsonFence(pathological);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  // No fence pair, no bare object: the trimmed text is returned as-is,
  // matching the old strategy-3 fallback.
  assert.equal(body, "```json a");
  assert.ok(elapsedMs < 2_000, `strip took ${elapsedMs.toFixed(0)}ms`);
});