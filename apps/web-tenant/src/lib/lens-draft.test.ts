import { test } from "bun:test";
import assert from "node:assert/strict";

import { isDraftDirty, lensFromDraft, renderedDraft, type LensDraft } from "./lens-draft";

/**
 * BOOP-341, B1 — the blocking review finding.
 *
 * These tests cover the PURE half of the editor: given raw text, what
 * number does it mean, and does the row count as edited. The other
 * half — that the input renders that raw text back rather than a
 * re-parsed number — lives in the React binding and is covered by
 * `e2e/40-tenant-lenses.spec.ts`, which types a decimal one character
 * at a time.
 *
 * The split is deliberate and was itself a review finding. A
 * function-level test asserting "the text I put in the buffer is the
 * text in the buffer" cannot fail and protects nothing; the real
 * regression (a numeric round-trip in the component) leaves every
 * test in this file green.
 */

const LENS = { name: "perf", prompt: "body" };

function draft(temperature: string, model = ""): LensDraft {
  return { model, temperature };
}

test("decimal text derives the number it spells", () => {
  // Falsifiable: a conversion that mishandled the separator
  // (Number("0.7") is 0.7, but parseInt or a split-on-dot would not)
  // fails here.
  assert.equal(lensFromDraft(LENS, draft("0.7")).lens.temperature, 0.7);
  assert.equal(lensFromDraft(LENS, draft("1.25")).lens.temperature, 1.25);
  assert.equal(lensFromDraft(LENS, draft(".5")).lens.temperature, 0.5);
});

test("a non-numeric temperature is an error, not a silent omit", () => {
  // The add form used to drop the value and report a successful
  // save. Callers must get an error they can show.
  for (const bad of ["hot", "1..2", "0,7", "NaN", "Infinity"]) {
    const built = lensFromDraft(LENS, draft(bad));
    assert.ok(built.error, `${bad} must produce an error`);
    assert.equal("temperature" in built.lens, false, `${bad} must not land a temperature`);
  }
});

test("blank means inherit, so the key is omitted", () => {
  for (const blank of ["", "   "]) {
    const built = lensFromDraft(LENS, { model: "", temperature: blank });
    assert.equal(built.error, null);
    assert.equal("temperature" in built.lens, false);
    assert.equal("model" in built.lens, false);
  }
});

test("the model rides through trimmed, and independently of temperature", () => {
  // A model with no temperature: the model applies, the temperature
  // key stays absent so the inherited value survives.
  const built = lensFromDraft(LENS, draft("", "  anthropic/claude-sonnet-4  "));
  assert.equal(built.error, null);
  assert.equal(built.lens.model, "anthropic/claude-sonnet-4");
  assert.equal("temperature" in built.lens, false);
});

test("the prompt and name are carried, never rebuilt from the draft", () => {
  // The draft only owns the overrides; a save must not drop the body.
  const built = lensFromDraft(LENS, draft("0.5"));
  assert.equal(built.lens.name, "perf");
  assert.equal(built.lens.prompt, "body");
});

test("zero and the band edges are numbers, not inherit", () => {
  // 0 and the band edges are real temperatures, not "unset". The
  // guard here is the blank test, and what these assertions catch is
  // truthiness on the PARSED NUMBER: rewriting the assignment as
  // `if (t) next.temperature = t` drops a stored 0, because 0 is
  // falsy, silently turning "always deterministic" into "inherit".
  //
  // (Truthiness on the trimmed string would NOT be caught — "0" is
  // truthy — so that is not the regression this pins.)
  for (const [text, want] of [["0", 0], ["2", 2], ["0.0", 0]] as const) {
    const built = lensFromDraft(LENS, draft(text));
    assert.equal(built.error, null);
    assert.equal(built.lens.temperature, want);
  }
});

test("isDraftDirty: an unparseable draft still reads as dirty", () => {
  // The regression this guards: if dirtiness were computed from the
  // *built* lens, garbage in an empty box would build an identical
  // lens, read as clean, hide the Save button, and strand the user.
  assert.equal(isDraftDirty(LENS, renderedDraft(LENS)), false);
  assert.equal(isDraftDirty(LENS, draft("hot")), true);
  assert.equal(isDraftDirty(LENS, draft("0.7")), true);
  assert.equal(isDraftDirty(LENS, draft("", "gpt")), true);

  // A stored lens renders back to itself, so a freshly loaded row is
  // never dirty.
  const stored = { name: "perf", prompt: "body", model: "m", temperature: 0.3 };
  assert.equal(isDraftDirty(stored, renderedDraft(stored)), false);
  assert.equal(isDraftDirty(stored, draft("0.7", "m")), true);
});
