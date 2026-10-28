import { describe, expect, test } from "bun:test";
import { budgetUsage } from "./budget-usage";

describe("budgetUsage", () => {
  test("keeps a rounded sub-cap spend below 100%", () => {
    const usage = budgetUsage(99.6, 100);
    expect(usage.ratio).toBeCloseTo(0.996);
    expect(usage.displayPct).toBe(99);
    expect(usage.overBudget).toBe(false);
    expect(usage.state).toBe("warning");
  });

  test("uses a strict hard-cap boundary and separates the alert threshold", () => {
    expect(budgetUsage(100, 100).state).toBe("warning");
    expect(budgetUsage(100, 100).overBudget).toBe(false);
    expect(budgetUsage(100.01, 100).state).toBe("over");
    expect(budgetUsage(100.01, 100).overBudget).toBe(true);
    expect(budgetUsage(79, 100).state).toBe("within");
    expect(budgetUsage(80, 100, 80).state).toBe("warning");
    expect(budgetUsage(80, 100, 90).state).toBe("within");
  });

  test("clamps percentage and threshold inputs safely", () => {
    expect(budgetUsage(140, 100).displayPct).toBe(140);
    expect(budgetUsage(140, 100).overBudget).toBe(true);
    expect(budgetUsage(50, 0).state).toBe("no-budget");
    expect(budgetUsage(Number.NaN, 100).displayPct).toBe(0);
    expect(budgetUsage(50, 100, 140).state).toBe("within");
  });
});
