import assert from "node:assert/strict";
import { test } from "node:test";

import { stripLeadingChars, stripTrailingChars } from "./strings.ts";

test("stripTrailingChars removes every trailing character in the set", () => {
  assert.equal(stripTrailingChars("src/app///", "/"), "src/app");
  assert.equal(stripTrailingChars("value.,;:", ".,;:"), "value");
  assert.equal(stripTrailingChars("value", "/"), "value");
  assert.equal(stripTrailingChars("///", "/"), "");
});

test("stripLeadingChars removes every leading character in the set", () => {
  assert.equal(stripLeadingChars("///src/app", "/"), "src/app");
  assert.equal(stripLeadingChars("`token", "`"), "token");
  assert.equal(stripLeadingChars("token", "`"), "token");
  assert.equal(stripLeadingChars("```", "`"), "");
});

test("a long run does not backtrack into a stall", () => {
  const input = `${" ".repeat(200_000)}x`;
  const started = Date.now();
  assert.equal(stripTrailingChars(input, " "), input);
  assert.ok(Date.now() - started < 1_000);
});
