import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  customSkillsSchema,
  MAX_CUSTOM_SKILLS,
  MAX_CUSTOM_SKILL_NAME_CHARS,
} from "./config-schemas";

/**
 * BOOP-341: the client-side mirror of the receiver's
 * validateCustomSkills. The point of these cases is drift: a doc
 * that passes here and 422s in the receiver is a form bug, not a
 * surprise. The Go validator is the source of truth — see
 * apps/receiver/internal/tenantconfig/fields.go — and these
 * assertions exist so the two cannot fork silently.
 */

test("customSkillsSchema: accepts the v2 lens entry", () => {
  for (const doc of [
    [],
    [{ name: "a", prompt: "p" }],
    [{ name: "a", prompt: "p", model: "anthropic/claude-sonnet-4" }],
    [{ name: "a", prompt: "p", temperature: 0 }],
    [{ name: "a", prompt: "p", temperature: 2 }],
    [{ name: "a", prompt: "p", temperature: 0.35 }],
  ]) {
    const parsed = customSkillsSchema.safeParse(doc);
    assert.equal(parsed.success, true, `${JSON.stringify(doc)} should pass: ${parsed.error?.issues}`);
  }
});

test("customSkillsSchema: prompt is required", () => {
  // The defect this closes: the receiver accepted {name} alone, the
  // runner skipped it, and the tenant saw a lens saved that never
  // dispatched. The prompt is the lens.
  for (const doc of [
    [{ name: "a" }],
    [{ name: "a", prompt: "" }],
    [{ name: "a", prompt: "   " }],
  ]) {
    const parsed = customSkillsSchema.safeParse(doc);
    assert.equal(parsed.success, false, `${JSON.stringify(doc)} should fail`);
  }
});

test("customSkillsSchema: rejects unknown keys, including the dead skill_set", () => {
  for (const doc of [
    [{ name: "a", prompt: "p", skill_set: ["code-quality"] }],
    [{ name: "a", prompt: "p", path: "./x" }],
  ]) {
    const parsed = customSkillsSchema.safeParse(doc);
    assert.equal(parsed.success, false, `${JSON.stringify(doc)} should fail`);
  }
});

test("customSkillsSchema: rejects duplicate names", () => {
  const parsed = customSkillsSchema.safeParse([
    { name: "a", prompt: "p" },
    { name: "a", prompt: "q" },
  ]);
  assert.equal(parsed.success, false);
});

test("customSkillsSchema: temperature stays in [0, 2]", () => {
  for (const temperature of [-0.1, 2.1, "hot", NaN]) {
    const parsed = customSkillsSchema.safeParse([{ name: "a", prompt: "p", temperature }]);
    assert.equal(parsed.success, false, `temperature ${temperature} should fail`);
  }
});

test("customSkillsSchema: bounds the count and the name length", () => {
  const many = Array.from({ length: MAX_CUSTOM_SKILLS }, (_, i) => ({ name: `lens-${i}`, prompt: "p" }));
  assert.equal(customSkillsSchema.safeParse(many).success, true, "the cap itself must pass");
  assert.equal(
    customSkillsSchema.safeParse([...many, { name: "one-too-many", prompt: "p" }]).success,
    false,
  );

  const atCap = { name: "x".repeat(MAX_CUSTOM_SKILL_NAME_CHARS), prompt: "p" };
  assert.equal(customSkillsSchema.safeParse([atCap]).success, true);
  assert.equal(
    customSkillsSchema.safeParse([{ ...atCap, name: "x".repeat(MAX_CUSTOM_SKILL_NAME_CHARS + 1) }]).success,
    false,
  );
});

test("customSkillsSchema: trims the name and prompt on the way through", () => {
  // The UI trims before sending and the runner trims the name again;
  // a lens that stored " perf " would be a lens that dispatched
  // under a different key than it was listed under.
  const parsed = customSkillsSchema.safeParse([{ name: "  perf  ", prompt: "  body  " }]);
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.data, [{ name: "perf", prompt: "body" }]);
});
