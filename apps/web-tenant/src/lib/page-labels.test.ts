import { describe, expect, test } from "bun:test";
import { pullRequestPageLabel } from "./page-labels";

describe("pullRequestPageLabel", () => {
  test("shares the same decoded owner/repo/number label across the page and title", () => {
    expect(pullRequestPageLabel("qubitquilt", "boop", 357)).toBe("qubitquilt/boop#357");
  });
  test("does not throw for malformed URL escapes", () => {
    expect(pullRequestPageLabel("owner%", "repo", "42")).toBe("owner%/repo#42");
  });
});
