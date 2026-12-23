import { describe, expect, test } from "bun:test";
import {
  CRITERION_DIMENSION_SPECS,
  availableDimensionsForDrafts,
  buildInitiativeTree,
  defaultGoalCriterionDrafts,
  formatCriteriaProgress,
  topLevelInitiatives,
  validateCriterionDrafts,
} from "./goals";
import type { Goal, Initiative } from "@boop/api-client/tenant";

const NOW = "2026-12-23T00:00:00Z";

function makeInit(id: string, title: string, parent_id?: string): Initiative {
  return {
    id,
    title,
    description: "",
    ...(parent_id ? { parent_id } : {}),
    created_at: NOW,
    updated_at: NOW,
  };
}

function makeGoal(id: string, title: string, initiative_id?: string): Goal {
  return {
    id,
    title,
    why: "",
    state: "draft",
    ...(initiative_id ? { initiative_id } : {}),
    criteria: [],
    created_at: NOW,
    updated_at: NOW,
  };
}

describe("goals domain helpers (BOOP-551)", () => {
  test("starts from the two platform default criteria", () => {
    const defaults = defaultGoalCriterionDrafts();
    expect(defaults.map((d) => d.dimension)).toEqual([
      "ticket-completion",
      "code-correctness",
    ]);
    expect(defaults.every((d) => d.thresholdText === "0.8")).toBe(true);
    expect(defaults.every((d) => d.question.trim().length > 0)).toBe(true);
  });

  test("offers only remaining unused platform dimensions", () => {
    const defaults = defaultGoalCriterionDrafts();
    const remaining = availableDimensionsForDrafts(defaults);
    expect(remaining.length).toBe(CRITERION_DIMENSION_SPECS.length - 2);
    expect(remaining.some((s) => s.dimension === "ticket-completion")).toBe(
      false,
    );
    expect(remaining.some((s) => s.dimension === "code-correctness")).toBe(
      false,
    );
    expect(remaining.some((s) => s.dimension === "change-clarity")).toBe(true);
  });

  test("formats zero criteria as '0 of 0 criteria'", () => {
    expect(formatCriteriaProgress(0, 0)).toBe("0 of 0 criteria");
    expect(formatCriteriaProgress(2, 5)).toBe("2 of 5 criteria");
  });

  test("validates criterion threshold bounds [0.5, 0.95] and required questions", () => {
    const low = validateCriterionDrafts([
      {
        dimension: "code-correctness",
        question: "Safe?",
        thresholdText: "0.45",
      },
    ]);
    expect(low.hasErrors).toBe(true);
    expect(low.errors["code-correctness"]?.threshold).toContain("[0.5, 0.95]");

    const high = validateCriterionDrafts([
      {
        dimension: "code-correctness",
        question: "Safe?",
        thresholdText: "0.99",
      },
    ]);
    expect(high.hasErrors).toBe(true);
    expect(high.errors["code-correctness"]?.threshold).toContain("[0.5, 0.95]");

    const blankQ = validateCriterionDrafts([
      {
        dimension: "ticket-completion",
        question: "   ",
        thresholdText: "0.8",
      },
    ]);
    expect(blankQ.hasErrors).toBe(true);
    expect(blankQ.errors["ticket-completion"]?.question).toContain("required");

    const ok = validateCriterionDrafts(defaultGoalCriterionDrafts());
    expect(ok.hasErrors).toBe(false);
    expect(ok.criteria).toHaveLength(2);
    expect(ok.criteria[0]?.threshold).toBe(0.8);
  });

  test("filters parent initiative choices to top-level only (1-level nesting)", () => {
    const top = makeInit("i-top", "Platform");
    const child = makeInit("i-child", "Auth", "i-top");
    expect(topLevelInitiatives([top, child]).map((i) => i.id)).toEqual([
      "i-top",
    ]);

    const g1 = makeGoal("g-1", "SSO", "i-top");
    const g2 = makeGoal("g-2", "Standalone");
    const tree = buildInitiativeTree([top, child], [g1, g2]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.nodes[0]?.children.map((c) => c.id)).toEqual(["i-child"]);
    expect(tree.nodes[0]?.goals.map((g) => g.id)).toEqual(["g-1"]);
    expect(tree.unassignedGoals.map((g) => g.id)).toEqual(["g-2"]);
  });
});
