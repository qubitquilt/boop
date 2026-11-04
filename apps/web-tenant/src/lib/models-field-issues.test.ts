import { describe, expect, test } from "bun:test";

import { modelsFieldIssues } from "./models-field-issues";

/**
 * BOOP-478 review: the model document's issue paths index the array
 * that was validated, not the rows on screen. This pins the mapping —
 * and because the helper takes the document itself, a page that went
 * back to the row keys could not call it.
 */
describe("modelsFieldIssues", () => {
  test("an issue maps to the stage that was sent, not the row above", () => {
    // The first row is cleared (it filters out of the document); the
    // second row is the invalid one. Zod reports path [0, "temperature"]
    // because only the second row reached the document.
    const doc = [{ stage: "classify", temperature: 3 }];
    const { fieldIssues, loose } = modelsFieldIssues(
      [{ path: [0, "temperature"], message: "Too big" }],
      doc,
    );
    expect(loose).toEqual([]);
    expect(fieldIssues).toEqual([
      {
        stage: "classify",
        field: "temperature",
        text: "0.temperature: Too big",
      },
    ]);
  });

  test("every control field maps; an unknown field stays loose", () => {
    const doc = [{ stage: "walkthrough" }, { stage: "narrate" }];
    const { fieldIssues, loose } = modelsFieldIssues(
      [
        { path: [0, "model"], message: "blank" },
        { path: [1, "max_tokens"], message: "positive" },
        { path: [1, "stage"], message: "required" },
      ],
      doc,
    );
    expect(fieldIssues.map((issue) => `${issue.stage}:${issue.field}`)).toEqual(
      ["walkthrough:model", "narrate:max_tokens"],
    );
    expect(loose).toEqual(["1.stage: required"]);
  });

  test("an issue with no path stays loose (the duplicate-stage refine)", () => {
    const { fieldIssues, loose } = modelsFieldIssues(
      [{ path: [], message: "each stage may appear at most once" }],
      [{ stage: "walkthrough" }],
    );
    expect(fieldIssues).toEqual([]);
    expect(loose).toEqual([": each stage may appear at most once"]);
  });

  test("an index past the sent document names no control", () => {
    const { fieldIssues, loose } = modelsFieldIssues(
      [{ path: [4, "model"], message: "blank" }],
      [{ stage: "walkthrough" }],
    );
    expect(fieldIssues).toEqual([]);
    expect(loose).toEqual(["4.model: blank"]);
  });
});
