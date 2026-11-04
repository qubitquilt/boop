/**
 * Maps the model document's zod issues onto the per-stage controls.
 *
 * The issue path indexes the document that was sent — the array built
 * from the non-empty rows — so the stages come from that same array.
 * That is why the parameter is the document, not the rows: a row-keyed
 * list would shift every index past a cleared row and put a later
 * stage's message under an earlier stage's control (BOOP-478 review),
 * and the type will not accept one.
 *
 * An issue that names no control — the duplicate-stage refine has no
 * path — is returned as a loose message for the form-level line.
 */
export type ModelFieldName = "model" | "temperature" | "max_tokens";

export type ModelFieldIssue = {
  stage: string;
  field: ModelFieldName;
  text: string;
};

const CONTROL_FIELDS: readonly string[] = [
  "model",
  "temperature",
  "max_tokens",
];

type IssueLike = { path: readonly PropertyKey[]; message: string };

export function modelsFieldIssues(
  issues: readonly IssueLike[],
  doc: readonly { stage: string }[],
): { fieldIssues: ModelFieldIssue[]; loose: string[] } {
  const fieldIssues: ModelFieldIssue[] = [];
  const loose: string[] = [];
  for (const issue of issues) {
    const text = `${issue.path.join(".")}: ${issue.message}`;
    const stageIndex = issue.path[0];
    const field = issue.path[1];
    const stage =
      typeof stageIndex === "number" ? doc[stageIndex]?.stage : undefined;
    if (
      stage &&
      typeof field === "string" &&
      CONTROL_FIELDS.includes(field)
    ) {
      fieldIssues.push({ stage, field: field as ModelFieldName, text });
    } else {
      loose.push(text);
    }
  }
  return { fieldIssues, loose };
}
