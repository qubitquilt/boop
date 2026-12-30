import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ACCEPTANCE_DIMENSION_LABELS,
  AcceptanceStrip,
  acceptanceCriterionId,
  acceptanceOutcome,
  confidenceAccessibleName,
  formatConfidence,
  type AcceptanceCriterion,
} from "./index";
import { TENANT_RUN_STATUS_LABELS, RUN_STATUS_LABELS } from "../run-status-badge";

/**
 * The styleguide's dimension table.
 *
 * The platform's dimensions live in the engine
 * (`apps/runner/src/lib/decisions/criteria.ts`) and their console-side
 * mirror is the styleguide's table. The API's criterion shape lands
 * with the goal endpoints (BOOP-551).
 *
 * The path is resolved from this file rather than from the working
 * directory, so the check is the same whether the suite runs from
 * `packages/ui` or from the repository root.
 */
const STYLEGUIDE_PATH = fileURLToPath(
  new URL("../../../../docs/design/styleguide.md", import.meta.url),
);

/**
 * The dimensions the styleguide's table declares.
 *
 * This is the shared platform source, not a copy of it: a dimension
 * the engine adds and the styleguide does not list yet fails the
 * engine's own contract test, and a dimension the styleguide lists
 * that the label map does not know fails here.
 */
function styleguideDimensions(): string[] {
  const lines = readFileSync(STYLEGUIDE_PATH, "utf8").split("\n");
  const header = lines.findIndex((line) => line.startsWith("| Dimension"));
  expect(header).toBeGreaterThanOrEqual(0);
  const dimensions: string[] = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const cell = line.split("|")[1]?.trim() ?? "";
    if (!cell) break;
    dimensions.push(cell.replace(/`/g, ""));
  }
  return dimensions;
}

const dimension = "ticket-completion";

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

  test("trusts the measured flag and only re-derives when it is absent", () => {
    // The API always sends `met`; for a measured criterion it is
    // authoritative, even when the wire confidence rounds up to the
    // threshold on a borderline value.
    expect(
      acceptanceOutcome(criterion({ confidence: 0.5, met: true })),
    ).toBe("met");
    expect(
      acceptanceOutcome(criterion({ confidence: 0.9, met: false })),
    ).toBe("not-met");
    expect(
      acceptanceOutcome(criterion({ confidence: 0.8, threshold: 0.8, met: false })),
    ).toBe("not-met");
    // A caller that bypassed the API and omitted `met` still gets the
    // verdict re-derived from the measurement against the bar.
    expect(acceptanceOutcome(criterion({ confidence: 0.91 }))).toBe("met");
    expect(acceptanceOutcome(criterion({ confidence: 0.5 }))).toBe("not-met");
    // The API serializes `met: false` for an unmeasured criterion;
    // nobody measured it, so it is not a criterion that failed.
    expect(
      acceptanceOutcome(criterion({ confidence: undefined, met: false })),
    ).toBe("not-measured");
  });

  test("a measurement that is not a number is not a measurement", () => {
    // The guard treats every value that is not a finite number as
    // unmeasured: a NaN is not "the provider said no", and an
    // infinity is not a confidence. Without these cases, dropping the
    // guard would leave this test green.
    expect(
      acceptanceOutcome(criterion({ confidence: Number.NaN, met: true })),
    ).toBe("not-measured");
    expect(
      acceptanceOutcome(criterion({ confidence: Number.POSITIVE_INFINITY })),
    ).toBe("not-measured");
    expect(
      acceptanceOutcome(criterion({ confidence: Number.NEGATIVE_INFINITY })),
    ).toBe("not-measured");
  });

  test("renders the outcome the measured flag decides", () => {
    // The rendered strip, not just the helper: a measured criterion's
    // `met` flag wins over the wire confidence.
    const under = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: 0.5, met: true })]} />,
    );
    expect(under).toContain('data-testid="acceptance-outcome-ticket-completion"');
    expect(under).toContain(">Met<");
    expect(under).not.toContain("Not met");

    const over = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: 0.9, met: false })]} />,
    );
    expect(over).toContain("Not met");
    expect(over).not.toContain(">Met<");

    const borderline = renderToStaticMarkup(
      <AcceptanceStrip
        criteria={[criterion({ confidence: 0.8, threshold: 0.8, met: false })]}
      />,
    );
    expect(borderline).toContain("Not met");

    // An absent or non-finite measurement renders as unmeasured, even
    // when the API sends `met: false`, not as a criterion that failed.
    const unmeasured = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: Number.NaN, met: true })]} />,
    );
    expect(unmeasured).toContain("Not measured");
    const apiUnmeasured = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: undefined, met: false })]} />,
    );
    expect(apiUnmeasured).toContain("Not measured");
    expect(apiUnmeasured).not.toContain("Not met");
  });

  test("says so when a criterion was not measured", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ confidence: undefined })]} />,
    );
    expect(html).toContain("Not measured");
    expect(html).toContain("threshold 80%");
  });

  test("labels every dimension the platform owns", () => {
    // The dimensions come from the styleguide's table, which is the
    // console-side mirror of the engine's list. A dimension the
    // platform adds and the mirror does not list fails the engine's
    // contract test; a dimension the mirror lists and the label map
    // does not know fails here.
    const dimensions = styleguideDimensions();
    expect(dimensions.length).toBeGreaterThan(0);
    for (const name of dimensions) {
      expect(ACCEPTANCE_DIMENSION_LABELS[name]).toBeTruthy();
    }
    expect(Object.keys(ACCEPTANCE_DIMENSION_LABELS).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
      [...dimensions].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

  test("the label map cannot be changed by a caller", () => {
    // The map is shared by every strip on the page. A caller that
    // could write to it would change what all of them render.
    expect(Object.isFrozen(ACCEPTANCE_DIMENSION_LABELS)).toBe(true);
  });

  test("shows a dimension it has no label for as the raw name", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ dimension: "brand-new" })]} />,
    );
    expect(html).toContain("brand-new");
  });

  test("two criteria that share a dimension do not collide", () => {
    // The definition schema holds one criterion per dimension, so a
    // list that breaks that rule is refused at the input boundary. A
    // caller that bypasses the schema still gets two rows that do not
    // share a key or a test id.
    const html = renderToStaticMarkup(
      <AcceptanceStrip
        criteria={[
          criterion({ question: "First question?" }),
          criterion({ question: "Second question?" }),
        ]}
      />,
    );
    expect(html).toContain('data-testid="acceptance-criterion-ticket-completion"');
    expect(html).toContain(
      'data-testid="acceptance-criterion-ticket-completion-2"',
    );
    expect(
      acceptanceCriterionId(criterion(), 0),
    ).toBe("ticket-completion");
    expect(acceptanceCriterionId(criterion(), 1)).toBe(
      "ticket-completion-2",
    );
  });

  test("renders the evidence that decided a criterion", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip
        criteria={[
          criterion({
            confidence: 0.62,
            evidence: [
              "Two findings block the change.",
              "Nil pointer dereference in handler",
            ],
          }),
        ]}
      />,
    );
    expect(html).toContain('data-testid="acceptance-evidence-ticket-completion"');
    expect(html).toContain("Two findings block the change.");
    expect(html).toContain("Nil pointer dereference in handler");
  });

  test("wraps question text rather than truncating at 390px", () => {
    const longQuestion =
      "Does the change deliver every requirement in the linked ticket, including the edge cases the workspace called out?";
    const html = renderToStaticMarkup(
      <AcceptanceStrip criteria={[criterion({ question: longQuestion })]} />,
    );
    expect(html).toContain(longQuestion);
    // break-words lets a long question wrap inside a 390px column; no
    // truncation or nowrap class on the question may silence it.
    const questionTag = html.match(/<p[^>]*>[^<]*Does the change deliver every requirement/)?.[0];
    expect(questionTag).toBeDefined();
    expect(questionTag).toContain("break-words");
    expect(questionTag).not.toMatch(/truncate|whitespace-nowrap|text-ellipsis/);
  });

  test("uses the shared outcome vocabulary, never the tenant run-state words", () => {
    const html = renderToStaticMarkup(
      <AcceptanceStrip
        criteria={[
          criterion({ dimension: "ticket-completion", confidence: 0.91 }),
          criterion({ dimension: "code-correctness", confidence: 0.62 }),
          criterion({
            dimension: "change-clarity",
            confidence: undefined,
            question: "Can a reader follow the change?",
          }),
        ]}
      />,
    );
    expect(html).toContain(">Met<");
    expect(html).toContain("Not met");
    expect(html).toContain("Not measured");
    // The tenant's words for a run state describe a job, not a
    // criterion's answer. They must never leak into the strip.
    const tenantOnly = new Set(
      Object.values(TENANT_RUN_STATUS_LABELS).filter(
        (label) => !Object.values(RUN_STATUS_LABELS).includes(label),
      ),
    );
    for (const word of tenantOnly) {
      expect(html).not.toContain(word);
    }
    expect(tenantOnly.has("Starting")).toBe(true);
    expect(tenantOnly.has("Waiting")).toBe(true);
    expect(html).not.toContain("0.91");
    expect(html).not.toContain("0.62");
  });

  test("renders nothing for an empty goal", () => {
    expect(renderToStaticMarkup(<AcceptanceStrip criteria={[]} />)).toBe("");
  });
});
