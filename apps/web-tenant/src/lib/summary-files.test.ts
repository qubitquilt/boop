import { describe, expect, it } from "bun:test";

import { filesTouchedLine } from "./summary-files";

describe("summary files touched", () => {
  it("counts the artifact's set when it recorded one", () => {
    expect(filesTouchedLine(true, ["a", "b"], ["derived"])).toEqual({
      known: true,
      count: 2,
    });
  });

  it("keeps a measured empty set at zero", () => {
    expect(filesTouchedLine(true, [], ["derived"])).toEqual({
      known: true,
      count: 0,
    });
  });

  it("reports an absent artifact field as unknown, not zero", () => {
    expect(filesTouchedLine(true, undefined, ["derived"])).toEqual({
      known: false,
      count: 0,
    });
  });

  it("falls back to the findings-derived list without an artifact", () => {
    expect(filesTouchedLine(false, undefined, ["a", "b", "c"])).toEqual({
      known: true,
      count: 3,
    });
  });
});
