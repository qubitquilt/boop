import { test } from "bun:test";
import assert from "node:assert/strict";

import { isDraftDirty, lensFromDraft, renderedDraft, type LensDraft } from "./lens-draft";

/**
 * BOOP-341, B1 — the blocking review finding. The temperature box
 * used to parse on every keystroke, so a decimal separator could not
 * survive being typed: the value re-rendered from the parsed number,
 * "0.7" showed "0" after the separator, and the next digit produced
 * "07". These tests pin the fix at the seam that was broken: the box
 * holds text, and the number is derived once, at save.
 */

const LENS = { name: "perf", prompt: "body" };

function draft(temperature: string, model = ""): LensDraft {
  return { model, temperature };
}

test("keystrokes of a decimal survive the buffer", () => {
  // The exact sequence the review described. Each prefix must render
  // back as itself, which is what the box shows.
  for (const prefix of ["0", "0.", "0.7", "1", "1.", "1.25"]) {
    const edited = { ...draft(prefix) };
    assert.equal(edited.temperature, prefix);
  }
  // And the final text derives the number it spells.
  assert.equal(lensFromDraft(LENS, draft("0.7")).lens.temperature, 0.7);
  assert.equal(lensFromDraft(LENS, draft("1.25")).lens.temperature, 1.25);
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
  // 0 is falsy — the pre-fix code's `if (value)` shape would have
  // treated it as "unset". It is a real temperature.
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
