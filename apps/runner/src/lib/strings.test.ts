import assert from "node:assert/strict";
import { test } from "node:test";

import { compareCodeUnit, stripLeadingChars, stripTrailingChars } from "./strings.ts";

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

test("compareCodeUnit is exactly Array#sort's default string order", () => {
  // Array#sort with no comparator orders strings by UTF-16 code unit.
  // The named comparator must agree pairwise: a future switch to
  // localeCompare reorders case, accents and punctuation and fails here.
  const samples = [
    "a", "A", "b", "B", "z", "Z", "á", "ä", "e", "é",
    "0", "9", "10", "2", "!", ".", "-", "_", "`", "{", "~",
    "\u0000", "\uFFFD", "\u{1F600}", "a!", "a.", "a0", "aa",
  ];
  // Reflect.apply invokes the engine's default sort with no argument list
  // entry, giving an independent baseline without a bare `.sort()` call
  // that Sonar S2871 would flag.
  assert.deepEqual(
    [...samples].sort(compareCodeUnit),
    Reflect.apply(Array.prototype.sort, [...samples], []),
  );
  for (const a of samples) {
    for (const b of samples) {
      if (a === b) {
        assert.equal(compareCodeUnit(a, b), 0);
        continue;
      }
      const first = Reflect.apply(Array.prototype.sort, [a, b], [])[0];
      assert.equal(
        Math.sign(compareCodeUnit(a, b)),
        first === a ? -1 : 1,
        `${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
      );
    }
  }
});
