import { test } from "bun:test";
import assert from "node:assert/strict";

import {
  isDraftDirty,
  lensWriteRefusal,
  mergeLensDraft,
  renderedDraft,
  type LensDraft,
} from "./lens-draft";

/**
 * BOOP-341, B1: the blocking review finding.
 *
 * These tests cover the PURE half of the editor: given raw text, what
 * number does it mean, and does the row count as edited. The other
 * half, namely that the input renders that raw text back rather than a
 * re-parsed number, lives in the React binding and is covered by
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
  assert.equal(mergeLensDraft(LENS, draft("0.7")).lens.temperature, 0.7);
  assert.equal(mergeLensDraft(LENS, draft("1.25")).lens.temperature, 1.25);
  assert.equal(mergeLensDraft(LENS, draft(".5")).lens.temperature, 0.5);
});

test("a non-numeric temperature is an error, not a silent omit", () => {
  // The add form used to drop the value and report a successful
  // save. Callers must get an error they can show.
  for (const bad of ["hot", "1..2", "0,7", "NaN", "Infinity"]) {
    const built = mergeLensDraft(LENS, draft(bad));
    assert.ok(built.error, `${bad} must produce an error`);
    assert.equal("temperature" in built.lens, false, `${bad} must not land a temperature`);
  }
});

test("on error the ORIGINAL lens is returned, so a skipped error check is a no-op", () => {
  // Both callers check `error`, but this pins what a future caller
  // that ignores it gets. The earlier behavior returned the partial
  // merge, which would have saved a lens with its temperature silently
  // dropped: `built.lens.temperature` would be undefined here.
  const stored = { name: "perf", prompt: "body", temperature: 0.4 };
  const built = mergeLensDraft(stored, draft("hot"));
  assert.ok(built.error);
  assert.equal(built.lens.temperature, 0.4, "the stored temperature must survive");
  assert.deepEqual(built.lens, stored);
});

test("an out-of-band temperature is an error here, not only at the schema", () => {
  // The error message promises a 0-2 band, so this function has to
  // enforce it: a message that only the later zod gate makes true is
  // a comment pretending to be a check. `5` used to pass silently.
  for (const bad of ["5", "-0.1", "2.1", "100"]) {
    const built = mergeLensDraft(LENS, draft(bad));
    assert.ok(built.error, `${bad} must produce an error`);
    assert.equal("temperature" in built.lens, false, `${bad} must not land a temperature`);
  }
  // The band edges themselves stay valid.
  for (const [text, want] of [["0", 0], ["2", 2]] as const) {
    const built = mergeLensDraft(LENS, draft(text));
    assert.equal(built.error, null, `${text} must pass`);
    assert.equal(built.lens.temperature, want);
  }
});

test("blank means inherit, so the key is omitted", () => {
  for (const blank of ["", "   "]) {
    const built = mergeLensDraft(LENS, { model: "", temperature: blank });
    assert.equal(built.error, null);
    assert.equal("temperature" in built.lens, false);
    assert.equal("model" in built.lens, false);
  }
});

test("the model rides through trimmed, and independently of temperature", () => {
  // A model with no temperature: the model applies, the temperature
  // key stays absent so the inherited value survives.
  const built = mergeLensDraft(LENS, draft("", "  anthropic/claude-sonnet-4  "));
  assert.equal(built.error, null);
  assert.equal(built.lens.model, "anthropic/claude-sonnet-4");
  assert.equal("temperature" in built.lens, false);
});

test("the prompt and name are carried, never rebuilt from the draft", () => {
  // The draft only owns the overrides; a save must not drop the body.
  const built = mergeLensDraft(LENS, draft("0.5"));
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
  // (Truthiness on the trimmed string would NOT be caught: "0" is
  // truthy, so that is not the regression this pins.)
  for (const [text, want] of [["0", 0], ["2", 2], ["0.0", 0]] as const) {
    const built = mergeLensDraft(LENS, draft(text));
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

// --- the write gate (BOOP-341, review #7 F1) ----------------------------
//
// Every save on the skills screen replaces a stored array wholesale,
// so a write issued from unloaded state is a delete, not an edit. The
// decision lives here so it can be tested without a browser.

test("lensWriteRefusal: ready is the only state a write may run from", () => {
  assert.equal(lensWriteRefusal("ready", "Your saved lenses"), null);
  for (const state of ["loading", "failed"] as const) {
    const refusal = lensWriteRefusal(state, "Your saved lenses");
    assert.ok(refusal, `${state} must refuse`);
    assert.match(String(refusal), /could not be loaded/);
    assert.match(String(refusal), /overwriting it/);
  }
});

test("lensWriteRefusal: the artifact is named, because two stored things share the gate", () => {
  // `saveLenses` and `patchSkillSet` both route through this refusal,
  // but the thing at risk differs: the lens array on one path, the
  // stored skill set on the other. A message naming lenses would be
  // wrong on the second.
  const lenses = lensWriteRefusal("failed", "Your saved lenses") ?? "";
  const skillSet = lensWriteRefusal("failed", "Your saved skill set") ?? "";
  assert.match(String(lenses), /Your saved lenses/);
  assert.match(String(skillSet), /Your saved skill set/);
  assert.doesNotMatch(skillSet, /lens/);
});
