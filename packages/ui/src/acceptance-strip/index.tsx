import { CheckIcon, CircleHelpIcon, XIcon } from "lucide-react";
import type { ComponentType, SVGProps } from "react";

import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";

/**
 * The acceptance strip (BOOP-552).
 *
 * It shows a goal's criteria and how each one came out, with the
 * threshold every result was measured against. The threshold is on
 * the strip on purpose: "Met" without the bar it cleared is a verdict
 * the reader has to take on trust.
 *
 * The confidence renders as a percentage, not as a bare decimal. A
 * reader who sees "80.4%" knows what to compare against "80%"; a
 * reader who sees "0.804" has to do the arithmetic first, and the
 * point of the strip is that nobody has to.
 */

/**
 * One criterion's result, as the strip renders it.
 *
 * A criteria list holds one criterion per dimension: the dimension
 * vocabulary is closed and the definition schema refuses a list that
 * carries one twice. The dimension is therefore the criterion's
 * identity here, and it is the React key and the test id.
 */
export type AcceptanceCriterion = {
  /**
   * The platform dimension the criterion judges. The strip labels it
   * for a reader; an unknown dimension falls back to the raw name,
   * because a missing label must not hide the criterion.
   */
  dimension: string;
  /** The question the criterion asks. */
  question: string;
  /** The threshold the result was measured against. */
  threshold: number;
  /**
   * The measured value. Absent means the criterion was not measured,
   * which is not the same as a measurement of zero.
   */
  confidence?: number;
  /**
   * Whether the measurement cleared the threshold, as decided by the
   * receiver in float64 precision. For a measured criterion the strip
   * trusts this flag and only re-derives the verdict from the confidence
   * against the threshold when it is absent. An unmeasured criterion is
   * never met, even when the API serializes `met: false` for it.
   */
  met?: boolean;
  /**
   * The findings or reasons that decided the criterion (BOOP-556).
   * Shown beneath the question so the verdict is checkable without
   * leaving the strip.
   */
  evidence?: string[];
};

/**
 * The dimension's display label.
 *
 * The dimension names are engine tokens ("ticket-completion"); the
 * strip shows them as words ("Ticket completion"). A dimension with
 * no label here is a dimension the console has not been taught, and
 * it falls back to the raw name.
 *
 * The map is frozen: it is shared by every strip on the page, and a
 * caller that could write to it could change what every strip
 * renders.
 */
export const ACCEPTANCE_DIMENSION_LABELS: Readonly<Record<string, string>> =
  Object.freeze({
    "ticket-completion": "Ticket completion",
    "code-correctness": "Code correctness",
    "change-clarity": "Change clarity",
    "context-readiness": "Context readiness",
    "review-coverage": "Review coverage",
    "finding-severity": "Finding severity",
  });

/**
 * The identity of one criterion in a list.
 *
 * The dimension names a criterion. The vocabulary is closed, and the
 * definition schema holds one criterion per dimension in a list, so
 * the dimension is the criterion's identity in the console: its React
 * key and its test id.
 *
 * A list that carries the same dimension twice is refused by the
 * schema. A caller that bypasses the schema still gets two rows that
 * do not collide, because the second one is numbered.
 */
export function acceptanceCriterionId(
  criterion: AcceptanceCriterion,
  occurrence: number,
): string {
  return occurrence === 0
    ? criterion.dimension
    : `${criterion.dimension}-${occurrence + 1}`;
}

/**
 * The confidence as a percentage.
 *
 * One decimal place, and the trailing ".0" is dropped: 0.8 reads as
 * "80%" and 0.804 reads as "80.4%", so a result that cleared the bar
 * by a hair does not look identical to the bar itself.
 */
export function formatConfidence(value: number): string {
  if (!Number.isFinite(value)) return "0%";
  const percent = Math.round(value * 1000) / 10;
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(1)}%`;
}

/**
 * The confidence in words, for the accessible name.
 *
 * A screen reader reads "80.4%" as "80.4 percent" on its own, but
 * the sentence around it says what the number is: the confidence, and
 * the bar it was measured against.
 */
export function confidenceAccessibleName(
  confidence: number,
  threshold: number,
): string {
  return `confidence ${formatConfidence(confidence)} measured against a threshold of ${formatConfidence(threshold)}`;
}

type Outcome = "met" | "not-met" | "not-measured";

type OutcomeShape = {
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  fg: string;
  border: string;
};

const outcomes: Record<Outcome, OutcomeShape> = {
  met: {
    label: "Met",
    icon: CheckIcon,
    fg: "text-status-succeeded-fg",
    border: "border-tier-optional-border",
  },
  "not-met": {
    label: "Not met",
    icon: XIcon,
    fg: "text-status-failed-fg",
    border: "border-tier-blocking-border",
  },
  "not-measured": {
    label: "Not measured",
    icon: CircleHelpIcon,
    fg: "text-status-pending-fg",
    border: "border-border",
  },
};

/**
 * The outcome of one criterion.
 *
 * An absent or non-finite confidence means the criterion was not measured,
 * which is not the same as a failure — check that first, because the API
 * always serializes `met` (`false` even for an unmeasured criterion).
 * For a measured criterion the receiver's `met` flag is authoritative: it
 * was computed in float64 precision, while the wire confidence can round
 * up to the threshold on a borderline value. Re-derivation from
 * confidence and threshold is the fallback when `met` is absent (an older
 * schema or a caller that bypassed the API).
 */
export function acceptanceOutcome(criterion: AcceptanceCriterion): Outcome {
  if (criterion.confidence === undefined || !Number.isFinite(criterion.confidence)) {
    return "not-measured";
  }
  if (criterion.met !== undefined) {
    return criterion.met ? "met" : "not-met";
  }
  return criterion.confidence >= criterion.threshold ? "met" : "not-met";
}

/**
 * The strip.
 *
 * It is a list, so a reader hears how many criteria there are and
 * which one they are on. The list is unstyled and the spacing is
 * the strip's own, so the component sits wherever the console puts it.
 */
export function AcceptanceStrip({
  criteria,
  className,
}: {
  criteria: AcceptanceCriterion[];
  className?: string;
}) {
  if (criteria.length === 0) return null;
  // The identity of a criterion is its dimension, and a list holds
  // one criterion per dimension (the definition schema refuses a
  // list that does not). The count is here so a caller that bypasses
  // the schema still gets rows that do not collide.
  const occurrences = new Map<string, number>();
  return (
    <ul
      data-testid="acceptance-strip"
      className={cn("m-0 flex list-none flex-col gap-3 p-0", className)}
    >
      {criteria.map((criterion) => {
        const occurrence = occurrences.get(criterion.dimension) ?? 0;
        occurrences.set(criterion.dimension, occurrence + 1);
        const id = acceptanceCriterionId(criterion, occurrence);
        const outcome = acceptanceOutcome(criterion);
        const shape = outcomes[outcome];
        const Icon = shape.icon;
        const measured = outcome !== "not-measured";
        const confidence = criterion.confidence ?? 0;
        return (
          <li
            key={id}
            data-testid={`acceptance-criterion-${id}`}
            className="flex flex-col gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                {ACCEPTANCE_DIMENSION_LABELS[criterion.dimension] ??
                  criterion.dimension}
              </span>
              <Badge
                variant="outline"
                data-testid={`acceptance-outcome-${id}`}
                className={cn(
                  "gap-1.5 rounded-sm bg-transparent px-1.5 py-0 font-medium",
                  shape.fg,
                  shape.border,
                )}
              >
                <Icon aria-hidden className="size-3.5" />
                {shape.label}
              </Badge>
            </div>
            <p className="m-0 break-words text-sm text-muted-foreground">
              {criterion.question}
            </p>
            {criterion.evidence && criterion.evidence.length > 0 ? (
              <ul
                className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-muted-foreground"
                data-testid={`acceptance-evidence-${id}`}
              >
                {criterion.evidence.map((item, index) => (
                  <li key={`${index}-${item}`} className="break-words">
                    {item}
                  </li>
                ))}
              </ul>
            ) : null}
            <p
              className="m-0 text-xs text-muted-foreground"
              data-testid={`acceptance-measurement-${id}`}
            >
              {measured ? (
                <>
                  <span aria-hidden>
                    Confidence {formatConfidence(confidence)}, threshold{" "}
                    {formatConfidence(criterion.threshold)}
                  </span>
                  <span className="sr-only">
                    {confidenceAccessibleName(confidence, criterion.threshold)}
                  </span>
                </>
              ) : (
                <span>
                  Not measured, threshold {formatConfidence(criterion.threshold)}
                </span>
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
