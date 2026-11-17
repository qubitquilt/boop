// The workflow definition reader (BOOP-535).
//
// One file, two readers. This is the runner's: it reads the stage-level
// fields of a definition and ignores the workflow-level ones. The
// receiver's reader lives in `apps/receiver/internal/workflow` and
// reads the other half.
//
// The split is not a convenience. ADR-WORKFLOW-B-04 decision 2 settled
// it: the runner interprets a definition's stages, and the receiver
// holds the workflow's position in time. One engine, two views of one
// document.
//
// The digest travels with the document. The receiver computes it over
// the definition's bytes and the runner verifies the bytes it received
// against it, so a Job that carries a definition nobody approved
// refuses to start (BOOP-533 wires the check).

import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

import { DEFAULT_CRITERION_THRESHOLD } from "./decisions/policy.ts";
import {
  StageFieldsSchema,
  type Criterion,
  type StageFields,
} from "./definition.schema.ts";

/** The definition's bytes, as they travel. */
export type DefinitionBytes = string | Uint8Array;

/**
 * The digest of a definition: the sha256 of its bytes, in hex.
 *
 * It is a digest of the bytes, not of the parsed document, so the
 * digest is stable against anything that does not change the file:
 * a re-ordered key, a reformatted line, a comment. Two programs that
 * hash the same bytes get the same digest, which is the whole point:
 * the receiver computes it, the runner verifies it.
 *
 * The receiver computes the same value in Go
 * (`apps/receiver/internal/workflow/definition.go`), and the two
 * implementations are pinned to the same expected digest by their
 * tests. A change to either one that moves the digest breaks a test
 * on the other side.
 */
export function definitionDigest(bytes: DefinitionBytes): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Do these bytes match the digest the other side computed?
 *
 * A missing expectation is not a match. A Job that carries no digest
 * has nothing to verify against, and treating that as verified would
 * make the check a no-op exactly where it matters.
 */
export function digestMatches(
  bytes: DefinitionBytes,
  expected: string | undefined | null,
): boolean {
  if (typeof expected !== "string" || expected.trim() === "") return false;
  return definitionDigest(bytes) === expected.trim().toLowerCase();
}

/**
 * Read the stage-level fields of a definition.
 *
 * The workflow-level fields are not read here, and they are not
 * validated here either: a definition carrying a malformed
 * workflow-level field still runs. The runner is not the component
 * that fails on those fields — the receiver is, and the contract test
 * is what catches them before either side sees the file.
 *
 * A malformed stage-level field is the runner's own failure, and it
 * throws: the runner cannot walk a stage it cannot read.
 */
export function readStageFields(bytes: DefinitionBytes): StageFields {
  const raw = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
  let document: unknown;
  try {
    document = parseYaml(raw);
  } catch (err) {
    throw new Error(
      `the workflow definition is not valid YAML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = StageFieldsSchema.safeParse(document);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "definition"}: ${issue.message}`)
      .join("; ");
    throw new Error(`the workflow definition's stage fields are invalid: ${detail}`);
  }
  return parsed.data;
}

/**
 * The threshold a criterion gates on.
 *
 * The order is the criterion's own threshold, then the workflow's
 * default, then the runner's default of 0.8. The 0.8 lives in the
 * runner's threshold table (`decisions/policy.ts`), not in the
 * schema: a threshold is a calibration knob, and calibration belongs
 * where an operator can read it and later tune it against the recorded
 * decision rows.
 */
export function criterionThreshold(
  criterion: Pick<Criterion, "threshold">,
  workflowDefault?: number,
): number {
  return criterion.threshold ?? workflowDefault ?? DEFAULT_CRITERION_THRESHOLD;
}
