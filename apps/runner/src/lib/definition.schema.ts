// The workflow definition schema (BOOP-535).
//
// A workflow definition is a YAML document that two programs read: the
// receiver reads the workflow-level fields, the runner reads the
// stage-level fields. This module is the schema itself: the shapes,
// the rules that hold across the document, and the vocabulary the two
// sides share.
//
// The split is the load-bearing part of the schema. ADR-WORKFLOW-B-04
// decision 1 settled it: a definition field belongs to exactly one
// side, so a field the other side does not read is a silent no-op
// rather than a second engine. Two readers, one file, and the
// tolerance is the price of the split — each side ignores the other
// side's fields, including a malformed one.
//
// The schema's own README is `workflows/README.md`, next to the
// definitions. That file is the human-readable half of the schema;
// this file is the executable half, and the contract test
// (`definition.contract.test.ts`) is what keeps them in step.

import { z } from "zod";

import {
  CRITERION_DIMENSIONS,
  isCriterionDimension,
} from "./decisions/criteria.ts";
import {
  CRITERION_THRESHOLD_CEILING,
  CRITERION_THRESHOLD_FLOOR,
} from "./decisions/policy.ts";

/**
 * The three decision primitives a criterion may use.
 *
 * They are the Decisions API's three question shapes, named the way
 * the API names them (`apps/runner/src/lib/decisions/types.ts`):
 * `noul` is a yes/no proposition, `choice` is a pick-one, `score` is
 * a position on an ordered scale. A criterion's primitive decides what
 * its threshold is compared against: a `noul` answer carries no
 * confidence field, so its threshold applies to the noul value itself,
 * while `choice` and `score` gate on their confidence.
 */
export const CRITERION_PRIMITIVES = ["noul", "choice", "score"] as const;

/**
 * How a stage runs.
 *
 * `agent` (the default) is a stage the runner's model host executes.
 * `mechanical` is a deterministic stage with no model call: the
 * static-analysis pass and the lint gates are mechanical stages
 * (ADR-RETRO-C-02). The distinction is the schema's, not the
 * runner's — the runner's own stage table keeps the finer detail.
 */
export const STAGE_MODES = ["agent", "mechanical"] as const;

/**
 * The retry curves a stage may name.
 *
 * `exponential` is the runner's curve: the base is 1000ms, the cap is
 * 30000ms, and the attempt number is the exponent
 * (`apps/runner/src/lib/workflow.ts`). `none` spends no delay
 * between attempts. The schema does not name a curve the runner does
 * not implement.
 */
export const BACKOFFS = ["none", "exponential"] as const;

/**
 * An identifier: lower-case letters, digits and hyphens.
 *
 * The same shape a Kubernetes label value uses, because a stage id, a
 * checkpoint id and a workflow id all end up in labels, annotations
 * and file names. A token is never allowed to start with a hyphen, so
 * it can never read as a flag.
 */
const TokenSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    "a lower-case token: letters, digits and hyphens, starting with a letter or a digit",
  );

/**
 * A threshold: a probability inside the tenant's bounds.
 *
 * The bounds are the tenant's (BOOP-552): a criterion's threshold is
 * between the floor and the ceiling, and a criterion that carries none
 * inherits the default of 0.8. The bounds live in the runner's
 * threshold table (`decisions/policy.ts`), and the schema reads them
 * from there, so the two cannot drift.
 *
 * The floor is there on purpose: a threshold below it accepts more
 * than it rejects, and a gate that accepts everything is not a gate.
 * The ceiling is there for the same reason the other way: a gate at
 * 0.99 never fires on a real answer.
 */
const ThresholdSchema = z
  .number()
  .min(CRITERION_THRESHOLD_FLOOR)
  .max(CRITERION_THRESHOLD_CEILING);

/**
 * The units Go's duration parser reads, in nanoseconds.
 *
 * The micro sign and the Greek mu are two different characters that
 * both name a microsecond, and Go's parser reads both. The schema
 * reads both too, so the two readers cannot disagree about a duration
 * over a character neither of them can see.
 */
const DURATION_UNITS_IN_NS: Record<string, number> = {
  ns: 1,
  us: 1000,
  "µs": 1000,
  "μs": 1000,
  ms: 1e6,
  s: 1e9,
  m: 6e10,
  h: 3.6e12,
};

/**
 * The longest duration Go's parser can hold.
 *
 * Go's duration is an int64 of nanoseconds, so the longest one it can
 * read is 2^63-1 nanoseconds. The schema refuses a duration at or
 * above 2^63, which is the same limit to within a nanosecond: the
 * schema is never the more permissive of the two.
 */
const MAX_DURATION_NS = 9223372036854775808;

/**
 * The duration grammar, in the shape Go's `time.ParseDuration` reads.
 *
 * It is Go's own shape: a number, a unit, and as many of those as the
 * duration carries. A compound duration is one duration with several
 * components (`1h30m`), and the schema's README documents that form
 * because the receiver's parser reads it.
 */
const DURATION_PATTERN =
  /^[-+]?(([0-9]+(\.[0-9]*)?|\.[0-9]+)(ns|us|µs|μs|ms|s|m|h))+$/;

/**
 * A duration in nanoseconds, or null when the string is not one.
 *
 * It reads the way Go's parser reads: a number, then every letter
 * that follows it (the unit), then the next component. The unit is
 * all the letters there are, so `1ms` is a millisecond and not a
 * minute followed by a second.
 */
function durationNs(value: string): number | null {
  let rest = value.trim();
  let sign = 1;
  if (rest.startsWith("+")) {
    rest = rest.slice(1);
  } else if (rest.startsWith("-")) {
    sign = -1;
    rest = rest.slice(1);
  }
  if (rest === "") return null;
  let total = 0;
  while (rest !== "") {
    const match = /^([0-9]*(?:\.[0-9]*)?)([a-zµμ]+)/.exec(rest);
    if (!match) return null;
    const [, number, unit] = match;
    if (number === undefined || number === "" || number === ".") return null;
    if (unit === undefined) return null;
    const factor = DURATION_UNITS_IN_NS[unit];
    if (factor === undefined) return null;
    total += Number(number) * factor;
    rest = rest.slice(match[0].length);
  }
  return sign * total;
}

/**
 * A duration, in the shape Go's `time.ParseDuration` reads.
 *
 * The receiver parses the workflow's deadline with Go's duration
 * parser, so the schema's shape is that parser's: a number, a unit,
 * and as many of those as the duration carries, with the units Go
 * accepts (ns, us, µs, μs, ms, s, m, h). A definition that names a
 * unit Go cannot read fails the contract test rather than the
 * receiver's boot.
 *
 * The deadline is a budget, so the duration has to be more than zero.
 * The receiver's reader refuses a deadline that is not, and the schema
 * refuses it here too: a definition the contract test accepts is a
 * definition the receiver reads.
 */
const DurationSchema = z
  .string()
  .regex(
    DURATION_PATTERN,
    "a duration like 72h or 1h30m (the shape Go's time.ParseDuration reads)",
  )
  .refine(
    (value) => {
      const ns = durationNs(value);
      // A string that is not a duration at all is the pattern's
      // problem, and this check has nothing to say about it.
      if (ns === null) return true;
      return ns > 0;
    },
    "a deadline is a budget: it has to be more than zero",
  )
  .refine(
    (value) => {
      const ns = durationNs(value);
      if (ns === null) return true;
      return ns < MAX_DURATION_NS;
    },
    "a deadline has to fit in the longest duration the receiver can hold",
  );

/** The fields every criterion carries. */
const CriterionBase = {
  /**
   * The axis the criterion judges.
   *
   * A dimension is what two criteria are compared on, so it is a name
   * rather than prose: the review's goal judges `ticket-completion`
   * and `code-correctness`, and the tenant sees both components.
   */
  dimension: TokenSchema,
  /** The question the primitive asks. */
  question: z.string().min(1),
  /**
   * The threshold this criterion gates on.
   *
   * Absent means the criterion inherits: its own threshold first,
   * then the workflow's, then the runner's default of 0.8. The
   * default lives in the runner's threshold table
   * (`decisions/policy.ts`), not here — a threshold is a calibration
   * knob, and calibration belongs where an operator can read it.
   */
  threshold: ThresholdSchema.optional(),
};

/**
 * A yes/no criterion.
 *
 * The criterion shapes are strict: a key the schema does not know is
 * a mistake, and a mistake in a threshold is a criterion that quietly
 * inherits the default instead of the value the author wrote.
 */
export const NoulCriterionSchema = z.strictObject({
  ...CriterionBase,
  primitive: z.literal("noul"),
});

/** A pick-one criterion. The options are the set the answer chooses from. */
export const ChoiceCriterionSchema = z.strictObject({
  ...CriterionBase,
  primitive: z.literal("choice"),
  options: z.record(z.string(), z.string()),
});

/** An ordered-scale criterion. The scale runs low to high. */
export const ScoreCriterionSchema = z.strictObject({
  ...CriterionBase,
  primitive: z.literal("score"),
  scale: z.array(z.string().min(1)).min(1),
});

/**
 * A criterion: an exit condition a machine can check.
 *
 * The three shapes are a discriminated union on `primitive` rather
 * than one object with three optional fields, so a `choice` criterion
 * without its options is a type error and not a runtime surprise.
 */
export const CriterionSchema = z
  .discriminatedUnion("primitive", [
    NoulCriterionSchema,
    ChoiceCriterionSchema,
    ScoreCriterionSchema,
  ])
  .superRefine((criterion, ctx) => {
    // BOOP-552: the dimension is platform-fixed and the list is
    // closed. A criterion on a dimension nobody owns has no
    // evaluation contract, so the engine would have nothing to
    // judge it against.
    if (isCriterionDimension(criterion.dimension)) return;
    ctx.addIssue({
      code: "custom",
      path: ["dimension"],
      message: `${criterion.dimension} is not a platform dimension (${CRITERION_DIMENSIONS.join(", ")})`,
    });
  });

/**
 * A criteria list: one criterion per dimension.
 *
 * The dimension vocabulary is closed and every dimension carries one
 * evaluation contract, so two criteria on the same dimension are two
 * questions judged against the same contract. That is a mistake, and
 * it is a mistake the console could not render: the dimension is the
 * criterion's identity there, and two criteria sharing it would share
 * a key and a test id.
 *
 * The rule is enforced here, at the input boundary, so it holds for
 * every reader of a definition: the contract test and the runner's
 * own reader both refuse a list that carries a dimension twice.
 */
const CriteriaListSchema = z
  .array(CriterionSchema)
  .min(1)
  .superRefine((criteria, ctx) => {
    const seen = new Set<string>();
    for (const [index, criterion] of criteria.entries()) {
      if (seen.has(criterion.dimension)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "dimension"],
          message: `the dimension ${criterion.dimension} appears twice; a criterion list holds one criterion per dimension`,
        });
      }
      seen.add(criterion.dimension);
    }
  });

/**
 * The workflow's goal: what the run delivers and how it is judged.
 *
 * The deliverable is the receiver's field (it names what the run
 * produces); the criteria and the threshold are the runner's (it
 * judges them). Both live in one block because they are one goal.
 */
export const GoalSchema = z.strictObject({
  deliverable: TokenSchema,
  /** The workflow's default criterion threshold. */
  threshold: ThresholdSchema.optional(),
  criteria: CriteriaListSchema,
});

/**
 * The goal as the runner sees it: the criteria and the default
 * threshold. The deliverable is the receiver's field, so it is not
 * read here and not rejected here.
 */
const StageGoalSchema = z.object({
  threshold: ThresholdSchema.optional(),
  criteria: CriteriaListSchema,
});

/** A stage's retry budget. */
export const RetrySchema = z.strictObject({
  /**
   * How many attempts the stage may spend.
   *
   * Absent means the runner's own default (three attempts, the value
   * in `workflow.ts`). The schema does not restate it: the default
   * belongs to the runner, and a definition that restates it drifts.
   */
  attempts: z.number().int().min(1).optional(),
  /** The curve between attempts. */
  backoff: z.enum(BACKOFFS).optional(),
});

/**
 * A stage's child workflow: what the runner starts at this stage.
 *
 * The runner's field. The child must appear in the workflow's own
 * `dispatch` entries, which are the receiver's — the receiver holds
 * the parent-child links, so it has to know the child exists.
 */
export const StageDispatchSchema = z.strictObject({
  workflow: TokenSchema,
  payload: z.record(z.string(), z.unknown()).optional(),
});

/**
 * A stage's signal: what the runner emits to a waiting parent.
 *
 * The runner's field. The parent receives it through the workflow's
 * durable wait.
 */
export const StageSignalSchema = z.strictObject({
  topic: TokenSchema,
  payload: z.record(z.string(), z.unknown()).optional(),
});

/** One stage of a workflow. */
export const StageSchema = z.strictObject({
  id: TokenSchema,
  /** How the stage runs. Absent means `agent`. */
  mode: z.enum(STAGE_MODES).optional(),
  /**
   * What the stage leaves behind.
   *
   * Every stage declares one: the next stage, or the workflow,
   * consumes it. A stage that produces nothing cannot be checked.
   */
  deliverable: TokenSchema,
  /**
   * The stage's exit criteria.
   *
   * Absent means the stage has no criteria gate: its own
   * deterministic check is the gate. A mechanical stage (mode
   * `mechanical`) usually has none.
   */
  outcome: CriteriaListSchema.optional(),
  /** The stage's retry budget. */
  retry: RetrySchema.optional(),
  /**
   * The checkpoint a failure rewinds to.
   *
   * It names a checkpoint the workflow declares. The rewind is to the
   * checkpoint, not to the stage's start: the work before the
   * checkpoint is sound, and repeating it is the cost the checkpoint
   * exists to avoid.
   */
  rewind_to: TokenSchema.optional(),
  /** The child workflow this stage starts. */
  dispatch: StageDispatchSchema.optional(),
  /** The signal this stage emits to a waiting parent. */
  signal: StageSignalSchema.optional(),
});

/**
 * A workflow-level dispatch entry: a child workflow this workflow may
 * start.
 *
 * The receiver's field. The receiver holds the parent-child links and
 * the routing, so the set of children a workflow may dispatch is its
 * field; the runner's stage-level `dispatch` says which stage starts
 * which child.
 */
export const WorkflowDispatchSchema = z.strictObject({
  workflow: TokenSchema,
  /** The runner profile the child runs under. */
  profile: TokenSchema.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The whole definition document.
 *
 * This is the contract test's shape: every field, both sides'. The
 * two runtime readers do not use it — they use the narrower schemas
 * below, because each side reads only its own fields.
 */
export const DefinitionDocumentSchema = z.strictObject({
  /**
   * The workflow's id.
   *
   * It is the file's name without the extension: `workflows/<id>.yaml`.
   * The contract test checks the two agree, so a definition cannot be
   * filed under a name that is not its id.
   */
  workflow: TokenSchema,
  /** The definition's version. A definition is frozen per instance. */
  version: z.number().int().min(1),
  /** The runner profile the workflow runs under (ADR-WORKFLOW-B-03). */
  runner_profile: TokenSchema,
  /** The stage the run starts at. It names a stage of this workflow. */
  entry: TokenSchema,
  /** How long the workflow may run before it halts. */
  deadline: DurationSchema,
  goal: GoalSchema,
  /** The checkpoints a stage may rewind to. */
  checkpoints: z.array(TokenSchema).optional(),
  /** The workflow's stages, in order. */
  stages: z.array(StageSchema).min(1),
  /** The child workflows this workflow may dispatch. */
  dispatch: z.array(WorkflowDispatchSchema).optional(),
});

/**
 * The runner's view of a definition.
 *
 * The stage-level fields and the goal's criteria — the fields the
 * runner acts on. The workflow-level fields are not read here, and
 * zod strips them, so a definition carrying a malformed workflow-level
 * field still runs. That tolerance is deliberate: the two sides split
 * the fields, and each side ignores the other's.
 */
export const StageFieldsSchema = z.object({
  goal: StageGoalSchema.optional(),
  stages: z.array(StageSchema).min(1),
});

export type Criterion = z.infer<typeof CriterionSchema>;
export type Stage = z.infer<typeof StageSchema>;
export type Goal = z.infer<typeof GoalSchema>;
export type DefinitionDocument = z.infer<typeof DefinitionDocumentSchema>;
export type StageFields = z.infer<typeof StageFieldsSchema>;

/** One problem a definition has. */
export type DefinitionProblem = {
  /** Where the problem is, in the document's own path. */
  path: string;
  /** What is wrong, in words a person can act on. */
  message: string;
};

/**
 * Check a definition against the schema and the rules that hold
 * across the document.
 *
 * The rules are the ones a shape cannot express:
 *
 *   - the file is named after the workflow's id;
 *   - the entry names a stage of this workflow;
 *   - every stage's `rewind_to` names a checkpoint this workflow
 *     declares;
 *   - the stage ids are unique, and so are the checkpoint ids;
 *   - a stage's dispatch names a child the workflow's own dispatch
 *     entries declare.
 *
 * The problems are returned rather than thrown: a contract test wants
 * to report every problem in a file, not the first one.
 */
export function validateDefinition(
  doc: unknown,
  fileName?: string,
): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  const parsed = DefinitionDocumentSchema.safeParse(doc);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push({
        path: issue.path.join("."),
        message: issue.message,
      });
    }
    // The shape is broken. The rules below would report noise on top
    // of it, so the shape's problems are the answer.
    return problems;
  }
  const definition = parsed.data;

  if (fileName !== undefined) {
    const base = fileName.replace(/\.ya?ml$/, "");
    if (base !== definition.workflow) {
      problems.push({
        path: "workflow",
        message: `the file is named ${fileName} but the workflow's id is ${definition.workflow}; a definition is filed as <id>.yaml`,
      });
    }
  }

  const stageIds = new Set<string>();
  for (const stage of definition.stages) {
    if (stageIds.has(stage.id)) {
      problems.push({
        path: "stages",
        message: `the stage ${stage.id} appears twice; a stage id names one stage`,
      });
    }
    stageIds.add(stage.id);
  }

  if (!stageIds.has(definition.entry)) {
    problems.push({
      path: "entry",
      message: `the entry ${definition.entry} is not a stage of this workflow`,
    });
  }

  const checkpoints = new Set<string>();
  for (const checkpoint of definition.checkpoints ?? []) {
    if (checkpoints.has(checkpoint)) {
      problems.push({
        path: "checkpoints",
        message: `the checkpoint ${checkpoint} appears twice`,
      });
    }
    checkpoints.add(checkpoint);
  }
  for (const stage of definition.stages) {
    if (stage.rewind_to === undefined) continue;
    if (!checkpoints.has(stage.rewind_to)) {
      problems.push({
        path: "stages",
        message: `the stage ${stage.id} rewinds to ${stage.rewind_to}, which is not a checkpoint of this workflow`,
      });
    }
  }

  const declaredChildren = new Set(
    (definition.dispatch ?? []).map((entry) => entry.workflow),
  );
  for (const stage of definition.stages) {
    if (stage.dispatch === undefined) continue;
    if (!declaredChildren.has(stage.dispatch.workflow)) {
      problems.push({
        path: "stages",
        message: `the stage ${stage.id} dispatches ${stage.dispatch.workflow}, which the workflow's own dispatch entries do not declare`,
      });
    }
  }

  return problems;
}
