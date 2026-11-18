// The runner's workflow-definition gate and interpreter inputs (BOOP-533).
//
// BOOP-535 landed the reader: `definition.ts` takes bytes and returns
// the stage-level fields. This module is what feeds it in a Job and
// what turns its verdicts into interpreter behavior.
//
// The maintainer's 2026-11-16 ruling (ADR-WORKFLOW-B-04 decision 2)
// fixes the delivery contract:
//
//   - one fixed, read-only file path carries the definition bytes;
//   - with neither bytes nor BOOP_WORKFLOW_DIGEST, the bundled parity
//     definition runs, so today's Jobs are unchanged;
//   - with either one, both are required, and the digest is checked
//     against the exact bytes before the first stage.
//
// A refusal never reaches a stage. It produces a machine-readable halt
// reason that the terminal status carries verbatim. The runner reports
// the halt; it does not decide what the receiver does next.

import { readFile as defaultReadFile } from "node:fs/promises";

import { backstopMet } from "./decisions/backstops.ts";
import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  answerProbability,
  DECISION_POLICY,
  isDecisionEnabled,
} from "./decisions/policy.ts";
import type {
  DecisionQuestion,
  DecisionsResponse,
} from "./decisions/types.ts";
import {
  criterionThreshold,
  definitionDigest,
  digestMatches,
  readStageFields,
} from "./definition.ts";
import type {
  Criterion,
  Stage as DefinitionStage,
  StageFields,
} from "./definition.schema.ts";
import { PARITY_DEFINITION_YAML } from "./parity_definition.gen.ts";
import type { Ctx, Deps } from "../types.ts";

/** The env var the receiver's digest travels in. */
export const WORKFLOW_DIGEST_ENV = "BOOP_WORKFLOW_DIGEST";

/** The fixed, read-only path a mounted definition is read from. */
export const WORKFLOW_DEFINITION_PATH =
  "/home/runner/.config/runner/workflow.yaml";

/** The prefix that makes a halt reason machine-readable on the wire. */
export const HALT_REASON_PREFIX = "workflow_halt";

/**
 * Why a run stopped before or during the definition walk.
 *
 * A closed union, not a prose message. Each code carries the facts an
 * operator needs to tell the two refusal classes apart: a bad input
 * (the definition did not arrive as promised) and a bad outcome (a
 * stage spent its whole budget). The wire shape is the `key=value`
 * form `formatHaltReason` emits; `parseHaltReason` reads it back.
 */
export type WorkflowHaltReason =
  | { code: "definition_digest_mismatch"; expected: string; actual: string }
  | { code: "definition_input_incomplete"; missing: "bytes" | "digest" }
  | { code: "definition_unreadable"; path: string }
  | { code: "definition_invalid"; detail: string }
  | { code: "unknown_definition_stage"; stage: string }
  | {
      code: "workflow_goal_unmet";
      dimension: string;
      met: number;
      total: number;
    }
  | {
      code: "retry_budget_exhausted";
      stage: string;
      spent: number;
      max: number;
      checkpoint: string;
    };

/** Drop characters that would break the `key=value` wire grammar. */
function haltValue(value: string | number): string {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, "_");
}

/**
 * The terminal status's reason, as a parseable string.
 *
 * The wire is the existing `reason` argument on the status POST, so
 * this adds no field to the API. The grammar is:
 *
 *   workflow_halt code=<code> <field>=<value> ...
 *
 * with fields in the order below, no spaces inside a value, and a
 * closed set of codes. Example:
 *
 *   workflow_halt code=retry_budget_exhausted stage=narrate spent=3 max=3 checkpoint=gather
 */
export function formatHaltReason(reason: WorkflowHaltReason): string {
  let fields: Array<[string, string | number]>;
  switch (reason.code) {
    case "definition_digest_mismatch":
      fields = [
        ["expected", reason.expected],
        ["actual", reason.actual],
      ];
      break;
    case "definition_input_incomplete":
      fields = [["missing", reason.missing]];
      break;
    case "definition_unreadable":
      fields = [["path", reason.path]];
      break;
    case "definition_invalid":
      fields = [["detail", reason.detail]];
      break;
    case "unknown_definition_stage":
      fields = [["stage", reason.stage]];
      break;
    case "workflow_goal_unmet":
      fields = [
        ["dimension", reason.dimension],
        ["met", reason.met],
        ["total", reason.total],
      ];
      break;
    case "retry_budget_exhausted":
      fields = [
        ["stage", reason.stage],
        ["spent", reason.spent],
        ["max", reason.max],
        ["checkpoint", reason.checkpoint],
      ];
      break;
  }
  return [
    HALT_REASON_PREFIX,
    `code=${reason.code}`,
    ...fields.map(([key, value]) => `${key}=${haltValue(value)}`),
  ].join(" ");
}

/**
 * Read a halt reason back off the wire. An unknown or malformed reason
 * is not a halt — the caller keeps whatever prose it had.
 */
export function parseHaltReason(value: string | null | undefined): WorkflowHaltReason | null {
  if (!value) return null;
  const parts = value.trim().split(/\s+/);
  if (parts[0] !== HALT_REASON_PREFIX) return null;
  const fields = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const at = part.indexOf("=");
    if (at < 1) return null;
    fields.set(part.slice(0, at), part.slice(at + 1));
  }
  const code = fields.get("code");
  const text = (key: string) => fields.get(key) ?? "";
  const count = (key: string) => {
    const parsed = Number(text(key));
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  switch (code) {
    case "definition_digest_mismatch":
      return {
        code,
        expected: text("expected"),
        actual: text("actual"),
      };
    case "definition_input_incomplete": {
      const missing = text("missing");
      return missing === "bytes" || missing === "digest"
        ? { code, missing }
        : null;
    }
    case "definition_unreadable":
      return { code, path: text("path") };
    case "definition_invalid":
      return { code, detail: text("detail") };
    case "unknown_definition_stage":
      return { code, stage: text("stage") };
    case "workflow_goal_unmet": {
      const met = count("met");
      const total = count("total");
      if (met === null || total === null) return null;
      return { code, dimension: text("dimension"), met, total };
    }
    case "retry_budget_exhausted": {
      const spent = count("spent");
      const max = count("max");
      if (spent === null || max === null) return null;
      return { code, stage: text("stage"), spent, max, checkpoint: text("checkpoint") };
    }
    default:
      return null;
  }
}

export type LoadedDefinition =
  | {
      ok: true;
      /** Which side of Option A supplied the bytes. */
      source: "bundled" | "file";
      /** The bytes the digest was computed over. */
      bytes: string;
      /** The hex sha256 of those exact bytes. */
      digest: string;
      definition: StageFields;
    }
  | { ok: false; halt: WorkflowHaltReason };

export type LoadDefinitionOptions = {
  /** `BOOP_WORKFLOW_DIGEST`, resolved once in loadConfig. */
  digest?: string | null;
  /** The fixed mount path; overridable for local runs and tests. */
  path?: string | null;
  /** Injectable so a refusal is testable without a mounted ConfigMap. */
  readFile?: (path: string) => Promise<string | Uint8Array>;
};

function isMissingFile(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function normalizeDigest(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed;
}

function parseDefinition(
  bytes: string,
  source: "bundled" | "file",
  digest: string,
): LoadedDefinition {
  try {
    return { ok: true, source, bytes, digest, definition: readStageFields(bytes) };
  } catch (err) {
    // The schema's first issue names the field that is wrong, which is
    // the actionable part. Prose is stripped: the halt stays on the
    // machine-readable grammar.
    const detail = String(err instanceof Error ? err.message : err)
      .split(";")[0]
      ?.split(":")[0]
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .slice(0, 80) ?? "definition_invalid";
    return { ok: false, halt: { code: "definition_invalid", detail: detail || "definition_invalid" } };
  }
}

/**
 * Resolve the definition a Job runs, before its first stage.
 *
 * Option A, settled by the maintainer: neither input means the bundled
 * parity definition; either input means both are required and the
 * digest must match the exact bytes. A missing mount is the same as no
 * mount only when no digest was supplied.
 */
export async function loadWorkflowDefinition(
  options: LoadDefinitionOptions = {},
): Promise<LoadedDefinition> {
  const path = options.path || WORKFLOW_DEFINITION_PATH;
  const expected = normalizeDigest(options.digest);
  const readFile = options.readFile ?? ((p: string) => defaultReadFile(p));

  let bytes: string | Uint8Array | undefined;
  try {
    bytes = await readFile(path);
  } catch (err) {
    if (!isMissingFile(err)) {
      return { ok: false, halt: { code: "definition_unreadable", path } };
    }
  }

  if (bytes === undefined) {
    if (expected === null) {
      return parseDefinition(PARITY_DEFINITION_YAML, "bundled", definitionDigest(PARITY_DEFINITION_YAML));
    }
    return { ok: false, halt: { code: "definition_input_incomplete", missing: "bytes" } };
  }
  if (expected === null) {
    return { ok: false, halt: { code: "definition_input_incomplete", missing: "digest" } };
  }

  const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
  if (!digestMatches(text, expected)) {
    return {
      ok: false,
      halt: { code: "definition_digest_mismatch", expected, actual: definitionDigest(text) },
    };
  }
  return parseDefinition(text, "file", expected);
}

/** The definition stage with this id, or undefined if it has none. */
export function definitionStage(
  definition: StageFields,
  id: string,
): DefinitionStage | undefined {
  return definition.stages.find((stage) => stage.id === id);
}

/**
 * Judge the workflow's declared goal once the defined stages are done.
 *
 * The local verdict here is a real observable fact: the walk reached
 * its end with every stage passing. With Jev off that is the verdict;
 * with the switch on, the goal criteria can override it.
 */
export async function evaluateWorkflowGoal(
  definition: StageFields,
  ctx: Ctx,
  deps: Deps,
): Promise<{ met: boolean; verdicts: CriterionVerdict[] }> {
  const criteria = definition.goal?.criteria;
  if (!criteria || criteria.length === 0) return { met: true, verdicts: [] };
  return evaluateStageOutcome(
    { id: "goal", deliverable: "workflow-goal", outcome: criteria },
    definition.goal?.threshold,
    {
      stageId: "goal",
      intent: "complete the workflow's declared goal",
      outcome: "every defined stage passed",
      deterministicMet: true,
    },
    ctx,
    deps,
  );
}

/** The stage outcome facts the criteria judge. */
export type StageOutcomeFacts = {
  stageId: string;
  /** What the stage was asked to do. */
  intent: string;
  /** What the stage produced. */
  outcome: string;
  /** The compiled gate's answer and a clean run: the local verdict. */
  deterministicMet: boolean;
};

export type CriterionVerdict = {
  dimension: string;
  primitive: Criterion["primitive"];
  met: boolean;
  probability: number;
  source: "deterministic" | "jev";
  threshold: number;
};

/** The Decisions API question for one criterion. */
function criterionQuestion(
  criterion: Criterion,
  facts: StageOutcomeFacts,
): DecisionQuestion {
  const instructions =
    `${criterion.question} Stage "${facts.stageId}" was asked to ${facts.intent}; ` +
    `it produced ${facts.outcome}.`;
  switch (criterion.primitive) {
    case "noul":
      return { type: "noul", instructions };
    case "choice":
      return { type: "choice", instructions, criteria: criterion.options };
    case "score":
      return { type: "score", instructions, criteria: criterion.scale };
  }
}

/**
 * Evaluate a stage's outcome criteria.
 *
 * Deterministic first, Jev second, reusing the C7 backstop: the stage's
 * own gate result is the local verdict, and Jev overrides it only when
 * its switch is on and it returned a readable probability. The switch
 * ships dark, so a parity run makes no decision call at all.
 */
export async function evaluateStageOutcome(
  stage: DefinitionStage,
  goalDefault: number | undefined,
  facts: StageOutcomeFacts,
  ctx: Ctx,
  deps: Deps,
): Promise<{ met: boolean; verdicts: CriterionVerdict[] }> {
  const outcome = stage.outcome;
  if (!outcome || outcome.length === 0) return { met: true, verdicts: [] };

  let response: DecisionsResponse | null = null;
  if (isDecisionEnabled("workflow_outcome", deps.env ?? {})) {
    const questions: Record<string, DecisionQuestion> = {};
    outcome.forEach((criterion, i) => {
      questions[`outcome_${i}`] = criterionQuestion(criterion, facts);
    });
    try {
      const call = await resolveDecider(
        deps,
        {
          model: ctx.decisionModel ?? null,
          sessionId: ctx.jobName ?? null,
        },
        deps.fetch,
      );
      response = await call(
        {
          state: {
            stage: facts.stageId,
            intent: facts.intent,
            outcome: facts.outcome,
          },
          questions,
        },
        { env: deps.env ?? {}, log: deps.log, decisionName: "workflow_outcome" },
      );
      deps.decideLensTelemetry?.push(
        decisionLensRow("workflow_outcome", response),
      );
    } catch (err) {
      (deps.errlog ?? deps.log)?.(
        "decisions",
        "workflow outcome decision failed; keeping the deterministic verdict",
        { err: String(err instanceof Error ? err.message : err) },
      );
      response = null;
    }
  }

  const verdicts = outcome.map((criterion, i): CriterionVerdict => {
    const threshold = criterionThreshold(
      criterion,
      goalDefault ?? DECISION_POLICY.workflow_outcome.minConfidence,
    );
    const answer = response?.answers[`outcome_${i}`];
    const probability = answer ? answerProbability(answer) : null;
    const verdict = backstopMet(facts.deterministicMet, probability, threshold);
    return {
      dimension: criterion.dimension,
      primitive: criterion.primitive,
      met: verdict.met,
      probability: probability ?? (verdict.met ? 1 : 0),
      source: verdict.source,
      threshold,
    };
  });
  return { met: verdicts.every((verdict) => verdict.met), verdicts };
}
