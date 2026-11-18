// The criterion vocabulary (BOOP-552).
//
// A criterion has two halves: the question the tenant writes, and the
// dimension behind it that the engine evaluates. The tenant picks
// which questions get asked; the dimension is platform-fixed, and the
// list of dimensions is closed.
//
// The closure is the point. A dimension is what the engine reads and
// what a met answer means, so a dimension nobody can define an
// evaluation contract for is a dimension the engine cannot judge.
// The list lives here, and every dimension on it carries its contract.
//
// What the tenant may change is the question and the threshold. The
// dimension, the stage structure and the wording of a platform-owned
// criterion are the platform's; see the bounds in
// `decisions/policy.ts` and the shapes in the API spec.

/**
 * The dimensions the platform owns.
 *
 * The list is closed: a criterion's dimension is one of these. The
 * contract test checks the list against the styleguide's dimension
 * table, which is the console-side mirror of it, so the two cannot
 * drift. The API's enum lands with the criterion's API shape
 * (BOOP-551), and the same test checks it against this list when it
 * does.
 */
export const CRITERION_DIMENSIONS = [
  "ticket-completion",
  "code-correctness",
  "change-clarity",
  "context-readiness",
  "review-coverage",
  "finding-severity",
] as const;

/** One of the platform's dimensions. */
export type CriterionDimension = (typeof CRITERION_DIMENSIONS)[number];

/**
 * The engine's evaluation contract for one dimension.
 *
 * `reads` is what the engine puts in front of the decision, and `met`
 * is what a met answer means. Both are written for a reader who has
 * to decide whether a criterion is asking the right question: a
 * criterion whose contract nobody can state is a criterion nobody can
 * hold the engine to.
 */
export type CriterionDimensionContract = {
  /** The axis the dimension judges. */
  dimension: CriterionDimension;
  /** What the engine reads to answer the criterion. */
  reads: string;
  /** What a met answer means. */
  met: string;
};

/**
 * The contract of every dimension, in the list's order.
 *
 * The order is the order the review's goal judges them in, and the
 * order the console's goal form offers them in.
 */
export const CRITERION_DIMENSION_CONTRACTS: readonly CriterionDimensionContract[] = [
  {
    dimension: "ticket-completion",
    reads:
      "the ticket the change claims to deliver, and the change itself",
    met: "the change delivers what the ticket asked for",
  },
  {
    dimension: "code-correctness",
    reads: "the change, and the evidence the review gathered about it",
    met: "the change is correct and safe to merge",
  },
  {
    dimension: "change-clarity",
    reads: "the change, and the way it is written",
    met: "a reader can follow the change without asking what it does",
  },
  {
    dimension: "context-readiness",
    reads: "the agent's context at the point the stage runs",
    met: "the inputs the stage needs are in the agent's context",
  },
  {
    dimension: "review-coverage",
    reads: "what the review read, and what it skipped",
    met: "the review read everything it had to read",
  },
  {
    dimension: "finding-severity",
    reads: "the finding, and the code it points at",
    met: "the severity assigned to the finding fits what it points at",
  },
];

/**
 * Is this one of the platform's dimensions?
 *
 * The definition schema asks this for every criterion it reads, so a
 * definition carrying a dimension nobody owns is refused rather than
 * judged against an undefined contract.
 */
export function isCriterionDimension(name: string): name is CriterionDimension {
  return (CRITERION_DIMENSIONS as readonly string[]).includes(name);
}

/**
 * The contract of a dimension.
 *
 * An unknown dimension has no contract, and the caller decides what
 * that means: the schema refuses the criterion, and the console does
 * not offer the dimension.
 */
export function criterionDimensionContract(
  dimension: string,
): CriterionDimensionContract | undefined {
  return CRITERION_DIMENSION_CONTRACTS.find(
    (contract) => contract.dimension === dimension,
  );
}
