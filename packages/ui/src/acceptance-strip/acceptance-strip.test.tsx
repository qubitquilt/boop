import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ACCEPTANCE_DIMENSION_LABELS,
  AcceptanceStrip,
  acceptanceOutcome,
  confidenceAccessibleName,
  formatConfidence,
  type AcceptanceCriterion,
} from "./index";

/**
 * The platform's dimensions.
 *
 * The list lives in the engine (`apps/runner/src/lib/decisions/criteria.ts`)
 * and its console-side mirror is the styleguide's table. The API's
 * criterion shape lands with the goal endpoints (BOOP-551).
 */
const DIMENSIONS = [
  "ticket-completion",
  "code-correctness",
  "change-clarity",
  "context-readiness",
  "review-coverage",
  "finding-severity",
] as const;

type CriterionDimension = (typeof DIMENSIONS)[number];

const dimension: CriterionDimension = "ticket-completion";

function criterion(
  overrides: Partial<AcceptanceCriterion> = {},
): AcceptanceCriterion {
  return {
    dimension,
    question: "Does the change deliver what the ticket asked for?",
    threshold: 0.8,
    confidence: 0.91,
    ...overrides,
  };
}

describe("acceptance strip", () => {
  test("shows the threshold the result was measured against", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion()]} />,
    );
    expect(html).toContain("Confidence 91%");
    expect(html).toContain("threshold 80%");
    // The threshold is on the strip, so "Met" is readable without a
    // lookup.
    expect(html).toContain("Met");
  });

  test("renders the confidence as a percentage, not a bare decimal", () => {
    expect(formatConfidence(0.91)).toBe("91%");
    expect(formatConfidence(0.8)).toBe("80%");
    // One decimal, so a result that cleared the bar by a hair does
    // not look identical to the bar.
    expect(formatConfidence(0.804)).toBe("80.4%");
    expect(formatConfidence(0)).toBe("0%");
  });

  test("gives the confidence an accessible name that says what it means", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: 0.804 })]} />,
    );
    expect(html).toContain("confidence 80.4% measured against a threshold of 80%");
    expect(html).toContain('class="sr-only"');
    expect(
      confidenceAccessibleName(0.804, 0.8),
    ).toBe("confidence 80.4% measured against a threshold of 80%");
  });

  test("reads the measurement against the bar rather than trusting the flag", () => {
    // A caller that claims "met" for a measurement under the bar
    // does not get to.
    expect(
      acceptanceOutcome(criterion({ confidence: 0.5, met: true })),
    ).toBe("not-met");
    expect(
      acceptanceOutcome(criterion({ confidence: 0.9, met: false })),
    ).toBe("met");
    // A criterion nobody measured is not a criterion that failed.
    expect(
      acceptanceOutcome(criterion({ confidence: undefined, met: false })),
    ).toBe("not-measured");
  });

  test("says so when a criterion was not measured", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: undefined })]} />,
    );
    expect(html).toContain("Not measured");
    expect(html).toContain("threshold 80%");
  });

  test("labels every dimension the platform owns", () => {
    // The labels come from the API's enum, so a dimension the
    // platform adds cannot reach the console unlabelled.
    const dimensions: CriterionDimension[] = [...DIMENSIONS];
    for (const name of dimensions) {
      expect(ACCEPTANCE_DIMENSION_LABELS[name]).toBeTruthy();
    }
    expect(Object.keys(ACCEPTANCE_DIMENSION_LABELS).sort()).toEqual(
      [...dimensions].sort(),
    );
  });

  test("shows a dimension it has no label for as the raw name", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ dimension: "brand-new" })]} />,
    );
    expect(html).toContain("brand-new");
  });

  test("renders nothing for an empty goal", () => {
    expect(renderToStaticMarkup(<AcceptanceStrip criteria={[]} />)).toBe("");
  });
});
