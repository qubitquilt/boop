import { describe, expect, test } from "bun:test";

import { modelsDocFromRows, modelsSchema } from "./config-schemas";
import { modelsFieldIssues } from "./models-field-issues";

/**
 * BOOP-478 review: the model document's issue paths index the array
 * that was validated, not the rows on screen. The first case drives
 * the whole save-side mapping — rows, the cleared-row filter, the
 * schema, then the issue mapping — through the same functions the page
 * composes, so a stage name that does not come from the validated
 * document cannot pass it.
 */
describe("modelsFieldIssues", () => {
  test("a cleared first row does not shift a later stage's error", () => {
    // The first row is cleared — the model id was deleted, leaving the
    // empty string — so it drops out of the document. The second row is
    // the invalid one. Zod reports path [0, "temperature"] because only
    // the second row reached the document — the error must land under
    // classify, not walkthrough.
    const rows = {
      walkthrough: { model: "" },
      classify: { model: "", temperature: 3 },
    };
    const doc = modelsDocFromRows(rows);
    const parsed = modelsSchema.safeParse(doc);
    if (!parsed.success) {
      const { fieldIssues, unmapped } = modelsFieldIssues(
        parsed.error.issues,
        doc,
      );
      expect(unmapped).toEqual([]);
      expect(fieldIssues).toEqual([
        {
          stage: "classify",
          field: "temperature",
          path: "0.temperature",
          message: "Too big: expected number to be <=2",
        },
      ]);
      return;
    }
    throw new Error("expected the document to fail validation");
  });

  test("every control field maps; an unknown field stays unmapped", () => {
    const doc = [{ stage: "walkthrough" }, { stage: "narrate" }];
    const { fieldIssues, unmapped } = modelsFieldIssues(
      [
        { path: [0, "model"], message: "blank" },
        { path: [1, "max_tokens"], message: "positive" },
        { path: [1, "stage"], message: "required" },
      ],
      doc,
    );
    expect(fieldIssues.map((i) => `${i.stage}:${i.field}`)).toEqual([
      "walkthrough:model",
      "narrate:max_tokens",
    ]);
    expect(unmapped).toEqual([
      { path: "1.stage", message: "required" },
    ]);
  });

  test("an issue with no path stays unmapped (the duplicate-stage refine)", () => {
    const { fieldIssues, unmapped } = modelsFieldIssues(
      [{ path: [], message: "each stage may appear at most once" }],
      [{ stage: "walkthrough" }],
    );
    expect(fieldIssues).toEqual([]);
    expect(unmapped).toEqual([
      { path: "", message: "each stage may appear at most once" },
    ]);
  });

  test("an index past the sent document names no control", () => {
    const { fieldIssues, unmapped } = modelsFieldIssues(
      [{ path: [4, "model"], message: "blank" }],
      [{ stage: "walkthrough" }],
    );
    expect(fieldIssues).toEqual([]);
    expect(unmapped).toEqual([{ path: "4.model", message: "blank" }]);
  });
});
