import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  customLensListSchema,
  MAX_CUSTOM_LENSES,
  MAX_CUSTOM_LENS_NAME_CHARS,
} from "./config-schemas";

/**
 * BOOP-341: the client-side mirror of the receiver's
 * validateCustomSkills. The point of these cases is drift: a doc
 * that passes here and 422s in the receiver is a form bug, not a
 * surprise. The Go validator is the source of truth: see
 * apps/receiver/internal/tenantconfig/fields.go, and these
 * assertions exist so the two cannot fork silently.
 */

test("customLensListSchema: accepts the v2 lens entry", () => {
  for (const doc of [
    [],
    [{ name: "a", prompt: "p" }],
    [{ name: "a", prompt: "p", model: "anthropic/claude-sonnet-4" }],
    [{ name: "a", prompt: "p", temperature: 0 }],
    [{ name: "a", prompt: "p", temperature: 2 }],
    [{ name: "a", prompt: "p", temperature: 0.35 }],
  ]) {
    const parsed = customLensListSchema.safeParse(doc);
    assert.equal(parsed.success, true, `${JSON.stringify(doc)} should pass: ${parsed.error?.issues}`);
  }
});

test("customLensListSchema: prompt is required", () => {
  // The defect this closes: the receiver accepted {name} alone, the
  // runner skipped it, and the tenant saw a lens saved that never
  // dispatched. The prompt is the lens.
  for (const doc of [
    [{ name: "a" }],
    [{ name: "a", prompt: "" }],
    [{ name: "a", prompt: "   " }],
  ]) {
    const parsed = customLensListSchema.safeParse(doc);
    assert.equal(parsed.success, false, `${JSON.stringify(doc)} should fail`);
  }
});

test("customLensListSchema: rejects unknown keys, including the dead skill_set", () => {
  for (const doc of [
    [{ name: "a", prompt: "p", skill_set: ["code-quality"] }],
    [{ name: "a", prompt: "p", path: "./x" }],
  ]) {
    const parsed = customLensListSchema.safeParse(doc);
    assert.equal(parsed.success, false, `${JSON.stringify(doc)} should fail`);
  }
});

test("customLensListSchema: rejects duplicate names", () => {
  const parsed = customLensListSchema.safeParse([
    { name: "a", prompt: "p" },
    { name: "a", prompt: "q" },
  ]);
  assert.equal(parsed.success, false);
});

test("customLensListSchema: temperature stays in [0, 2]", () => {
  for (const temperature of [-0.1, 2.1, "hot", Number.NaN]) {
    const parsed = customLensListSchema.safeParse([{ name: "a", prompt: "p", temperature }]);
    assert.equal(parsed.success, false, `temperature ${temperature} should fail`);
  }
});

test("customLensListSchema: bounds the count and the name length", () => {
  const many = Array.from({ length: MAX_CUSTOM_LENSES }, (_, i) => ({ name: `lens-${i}`, prompt: "p" }));
  assert.equal(customLensListSchema.safeParse(many).success, true, "the cap itself must pass");
  assert.equal(
    customLensListSchema.safeParse([...many, { name: "one-too-many", prompt: "p" }]).success,
    false,
  );

  const atCap = { name: "x".repeat(MAX_CUSTOM_LENS_NAME_CHARS), prompt: "p" };
  assert.equal(customLensListSchema.safeParse([atCap]).success, true);
  assert.equal(
    customLensListSchema.safeParse([{ ...atCap, name: "x".repeat(MAX_CUSTOM_LENS_NAME_CHARS + 1) }]).success,
    false,
  );
});

/**
 * The name cap counts code points, matching the receiver's
 * utf8.RuneCountInString. A byte cap here (or a UTF-16 `.max()`)
 * would accept a name the receiver rejects with a 422.
 */
test("customLensListSchema: the name cap counts code points, not UTF-16 units", () => {
  const cjk = "日".repeat(MAX_CUSTOM_LENS_NAME_CHARS);
  assert.equal(
    customLensListSchema.safeParse([{ name: cjk, prompt: "p" }]).success,
    true,
    `${MAX_CUSTOM_LENS_NAME_CHARS} CJK chars is at the cap and must pass`,
  );
  assert.equal(
    customLensListSchema.safeParse([{ name: cjk + "日", prompt: "p" }]).success,
    false,
    "one past the cap must fail",
  );
  // An astral-plane char is two UTF-16 units but one code point, so
  // a `.max()`-based cap would reject this a size early.
  const astral = "𝔘".repeat(MAX_CUSTOM_LENS_NAME_CHARS);
  assert.equal(customLensListSchema.safeParse([{ name: astral, prompt: "p" }]).success, true);
});

/** `null` is not a number. The receiver guards it explicitly. */
test("customLensListSchema: rejects null temperature and model", () => {
  assert.equal(
    customLensListSchema.safeParse([{ name: "a", prompt: "p", temperature: null }]).success,
    false,
  );
  assert.equal(
    customLensListSchema.safeParse([{ name: "a", prompt: "p", model: null }]).success,
    false,
  );
});

test("customLensListSchema: trims the name, keeps the prompt verbatim", () => {
  // The name is the dispatch key, so the console trims it before
  // sending: the receiver rejects a stored name that differs from
  // its trimmed form. The prompt is prose and rides through as-is.
  const parsed = customLensListSchema.safeParse([{ name: "  perf  ", prompt: "  body  " }]);
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.data, [{ name: "perf", prompt: "  body  " }]);
});

/** A whitespace-only prompt is not a prompt. */
test("customLensListSchema: rejects a whitespace-only prompt", () => {
  assert.equal(customLensListSchema.safeParse([{ name: "a", prompt: "   " }]).success, false);
});
