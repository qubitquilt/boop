import type { ModelsDoc } from "./config-schemas";

/**
 * Maps the model document's zod issues onto the per-stage controls.
 *
 * The issue path indexes the document that was sent — the array
 * `modelsDocFromRows` built — so the stages come from that same
 * document. That is why the parameter is the `ModelsDoc` itself, not
 * the rows: a row-keyed list would shift every index past a cleared
 * row and put a later stage's message under an earlier stage's control
 * (BOOP-478 review).
 *
 * The output is structured, not preformatted: each issue keeps its
 * dotted path and message, and the render site formats
 * `${path}: ${message}` once. `unmapped` holds the issues that name no
 * control — the duplicate-stage refine has no path — for the
 * form-level line.
 */
type ModelFieldName = "model" | "temperature" | "max_tokens";

/** The fields the models screen renders one control for, per stage. */
const CONTROL_FIELDS = [
  "model",
  "temperature",
  "max_tokens",
] as const satisfies readonly ModelFieldName[];

function isModelFieldName(value: string): value is ModelFieldName {
  return (CONTROL_FIELDS as readonly string[]).includes(value);
}

export type ModelFieldIssue = {
  stage: string;
  field: ModelFieldName;
  /** The dotted zod path, e.g. "0.temperature". */
  path: string;
  message: string;
};

export type UnmappedIssue = {
  path: string;
  message: string;
};

type IssueLike = { path: readonly PropertyKey[]; message: string };

export function modelsFieldIssues(
  issues: readonly IssueLike[],
  doc: ModelsDoc,
): { fieldIssues: ModelFieldIssue[]; unmapped: UnmappedIssue[] } {
  const fieldIssues: ModelFieldIssue[] = [];
  const unmapped: UnmappedIssue[] = [];
  for (const issue of issues) {
    const path = issue.path.join(".");
    const record = { path, message: issue.message };
    const stageIndex = issue.path[0];
    const field = issue.path[1];
    const stage =
      typeof stageIndex === "number" ? doc[stageIndex]?.stage : undefined;
    if (stage && typeof field === "string" && isModelFieldName(field)) {
      fieldIssues.push({ stage, field, ...record });
    } else {
      unmapped.push(record);
    }
  }
  return { fieldIssues, unmapped };
}
