// The concern-bundle assignment (BOOP-1372).
//
// The survey names the contracts a change touches; something has to
// decide which concern each contract is reviewed under. This module
// is that something: ONE Decisions API request carrying ONE choice
// question per contract, asked against the bundle catalog.
//
// The shape is the classifier's (`classify.ts`): one request, typed
// choice answers, the returned probabilities read through the shared
// policy helpers, and ONE degraded value for every failure path.
// The question is different — not "which skills" but "which concern
// bundle, for this contract" — but the client, the criteria
// vocabulary, and the threshold policy are the same ones, so the
// stage inherits the fallbacks the classifier already has.
//
// Three rules shape the result.
//
//   1. The criteria of a contract's question are the bundles that
//      apply to that contract's kind, plus a not-applicable option.
//      A bundle that cannot apply to the kind is not offered, the
//      way the classifier only ranks skills the tenant's tier can
//      actually run (BOOP-343): the criteria are the set of picks
//      that can be honoured, not the whole menu.
//
//   2. The always-on bundle for the contract's kind is added on top
//      of the model's answer. The model cannot drop a category the
//      catalog marked mandatory (the epic's rule: the plan picks
//      bundles, it cannot drop a category). The not-applicable
//      answer therefore means "this contract carries no concern of
//      its own" — it adds no bundle, and the always-on bundle still
//      stands.
//
//   3. The stage is fail-open. A failed request, a missing answer,
//      an answer of the wrong type, an answer that names an unknown
//      bundle, and an answer below the policy threshold all leave the
//      contract with its always-on bundle, and the run continues. The
//      assignment is an enhancement, never a gate.
//
// A contract whose assigned bundle IS the always-on bundle carries it
// once: the bundle list is a set, not a tally, so the model naming
// `maintainability` for an api contract (whose always-on bundle is
// `maintainability`) does not produce the bundle twice.
//
// The stage is NOT on the review's path yet (#1377 does the cutover).
// Nothing here writes to the review: the assignments ride on the
// run's state.

import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import {
  answerProbability,
  clearsThreshold,
  isDecisionEnabled,
} from "./decisions/policy.ts";
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionsResponse,
} from "./decisions/types.ts";
import { NOT_APPLICABLE_BUNDLE } from "./experts/bundle_catalog.ts";
import {
  BUNDLES,
  alwaysOnBundlesForContractKind,
  bundlesForContractKind,
} from "./experts/registry.ts";
import type { ContractKind } from "./experts/bundle_index.gen.ts";
import type {
  ContractAssignment,
  ContractCard,
  Ctx,
  Deps,
} from "../types.ts";

/**
 * The not-applicable option's key.
 *
 * It is a choice value like any other, so the model answers with it
 * and the runner reads it back the same way it reads a bundle name.
 * It is not a bundle name: the catalog's bundles are named for their
 * concern (`failure`, `interface`, `maintainability`), and this key
 * names the absence of one. `parseBundleCatalog` reserves the name,
 * so a bundle cannot take it and shadow the option.
 */
export const NOT_APPLICABLE = NOT_APPLICABLE_BUNDLE;

/**
 * What the not-applicable option means to the model.
 *
 * It says the contract carries no concern of its own. The always-on
 * bundle for the contract's kind still applies — the catalog made it
 * mandatory — so the option means "no bundle beyond the mandatory
 * one", not "no bundle at all".
 */
const NOT_APPLICABLE_CRITERION =
  "the contract carries no concern of its own: the always-on concern for its kind still applies";

/**
 * The criteria of one contract's question: the bundles that apply to
 * the contract's kind, each described by the catalog, plus the
 * not-applicable option.
 */
export function criteriaForKind(kind: ContractKind): Record<string, string> {
  const criteria: Record<string, string> = {};
  for (const name of bundlesForContractKind(kind)) {
    const bundle = BUNDLES[name];
    if (!bundle) continue;
    criteria[name] = bundle.description;
  }
  criteria[NOT_APPLICABLE] = NOT_APPLICABLE_CRITERION;
  return criteria;
}

/**
 * The instructions of one contract's question.
 *
 * The question names the contract it asks about, because one request
 * carries one question per contract and every question is evaluated
 * against the same state.
 */
function instructionsFor(card: ContractCard): string {
  return [
    `Which concern bundle should review the contract named "${card.contract}"?`,
    "",
    `Its kind is "${card.kind}". The criteria are the concern bundles that apply to a contract of that kind, plus an option for a contract that carries no concern of its own.`,
    "",
    "Answer with exactly one of the criteria. The contract is described in the state.",
  ].join("\n");
}

/**
 * The contract as the state carries it. The changed line ranges are
 * not here: a concern choice is not about line numbers, and the
 * ranges belong to the packet the partition builds.
 */
export type AssignmentContract = {
  contract: string;
  kind: ContractKind;
  files: string[];
  callers: string[];
  workflow: string;
  change: string;
};

/**
 * The state every question in the request is evaluated against: the
 * contracts the survey named.
 */
export type AssignmentState = {
  contracts: AssignmentContract[];
};

export function buildAssignmentState(cards: ContractCard[]): AssignmentState {
  return {
    contracts: cards.map((card) => ({
      contract: card.contract,
      kind: card.kind,
      files: [...card.files],
      callers: [...card.callers],
      workflow: card.workflow,
      change: card.change,
    })),
  };
}

/**
 * The question id of the contract at an index. The model never sees
 * the ids; they only key the answers back to the cards.
 */
function questionId(index: number): string {
  return `contract_${index}`;
}

/**
 * The request's questions: one choice question per contract, over the
 * bundle catalog.
 */
export function buildAssignmentQuestions(
  cards: ContractCard[],
): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  cards.forEach((card, index) => {
    questions[questionId(index)] = {
      type: "choice",
      instructions: instructionsFor(card),
      criteria: criteriaForKind(card.kind),
    };
  });
  return questions;
}

/**
 * What one answer said about one contract.
 */
export type AnswerReading = {
  /** The bundle the model named, when it named one that applies. */
  selected: string | null;
  /** True when the answer could not be used. */
  degraded: boolean;
  /** Why, for the run log. Empty when the answer was used. */
  reason: string;
};

/**
 * Read one contract's answer against the criteria its question sent.
 *
 * The order matters. The type comes first: only a choice answer can
 * name a criterion, and an answer of another type is reported as the
 * wrong answer it is rather than as one the request never carried.
 * The threshold comes next: an answer with no usable signal is not an
 * answer, whatever it names. Then the not-applicable option, which is
 * a legitimate outcome and not an error. Then the bundle: a bundle
 * the catalog does not have, and a bundle this contract was not
 * offered, are both answers the runner cannot honour, and the
 * contract keeps its always-on bundle.
 *
 * `offered` is the criteria the question actually sent, so the set
 * the model chose from and the set the runner validates against are
 * one list rather than two that can drift apart.
 */
export function readAssignmentAnswer(
  answer: DecisionAnswer | undefined,
  offered: readonly string[],
  env: Record<string, string | undefined>,
): AnswerReading {
  if (!answer) {
    return {
      selected: null,
      degraded: true,
      reason: "the request carried no answer for this contract",
    };
  }
  if (answer.type !== "choice") {
    return {
      selected: null,
      degraded: true,
      reason: `the answer was a ${answer.type} answer, not a choice`,
    };
  }
  if (!clearsThreshold(answer, "bundle_assignment", env)) {
    return {
      selected: null,
      degraded: true,
      reason: "the answer carried no usable signal",
    };
  }
  const choice = answer.choice;
  if (choice === NOT_APPLICABLE) {
    return {
      selected: null,
      degraded: false,
      reason: "the contract carries no concern of its own",
    };
  }
  if (!BUNDLES[choice]) {
    return {
      selected: null,
      degraded: true,
      reason: `the answer named "${choice}", which is not a bundle in the catalog`,
    };
  }
  if (!offered.includes(choice)) {
    return {
      selected: null,
      degraded: true,
      reason: `the answer named "${choice}", which the request did not offer this contract`,
    };
  }
  return { selected: choice, degraded: false, reason: "" };
}

/**
 * The assignment every contract gets when the model could not be
 * asked, or could not be heard: the always-on bundle for its kind and
 * nothing else.
 *
 * One value, so "what happens when the assignment cannot be made"
 * has one answer rather than one per failure path. A contract of a
 * kind the catalog marks no bundle always-on for carries no bundle
 * here: the runner does not invent a concern.
 */
export function alwaysOnAssignment(cards: ContractCard[]): ContractAssignment[] {
  return cards.map((card) => ({
    contract: card.contract,
    kind: card.kind,
    bundles: alwaysOnBundlesForContractKind(card.kind),
    selected: null,
    degraded: true,
  }));
}

/**
 * The assignment of one contract: the bundle the model named first,
 * then the always-on bundle for its kind — without a duplicate.
 *
 * BOOP-1394: putting the selected bundle first makes the model's
 * choice the contract's primary concern. The always-on bundle stays
 * in the list so the packet still carries and asks it, and when no
 * bundle was selected (not-applicable or degraded) the always-on
 * bundle stands first.
 */
function assign(
  card: ContractCard,
  selected: string | null,
  degraded: boolean,
): ContractAssignment {
  const bundles: string[] = [];
  if (selected !== null) {
    bundles.push(selected);
  }
  for (const alwaysOn of alwaysOnBundlesForContractKind(card.kind)) {
    if (!bundles.includes(alwaysOn)) {
      bundles.push(alwaysOn);
    }
  }
  return { contract: card.contract, kind: card.kind, bundles, selected, degraded };
}

/**
 * The result of the assignment.
 */
export type AssignmentResult = {
  /** One record per contract, in the order the cards came in. */
  assignments: ContractAssignment[];
  /** True when at least one contract's answer could not be used. */
  degraded: boolean;
};

/**
 * Assign a concern bundle to every contract.
 *
 * One request, one choice question per contract. The stage is
 * fail-open by contract: a failed request, a missing answer, an
 * answer of the wrong type, an answer naming an unknown bundle, and a
 * disabled decision all leave the caller with a usable assignment —
 * every contract carries its always-on bundle — and the run
 * continues.
 */
export async function runBundleAssignment(
  ctx: Ctx,
  deps: Deps,
  cards: ContractCard[],
): Promise<AssignmentResult> {
  if (cards.length === 0) {
    return { assignments: [], degraded: false };
  }
  const env = deps.env ?? {};
  if (!isDecisionEnabled("bundle_assignment", env)) {
    deps.log?.("assign", "the bundle assignment is off; the always-on bundles stand alone", {});
    return { assignments: alwaysOnAssignment(cards), degraded: true };
  }

  const decide = await resolveDecider(
    deps,
    {
      model: ctx.decisionModel ?? null,
      sessionId: ctx.jobName ?? null,
    },
    deps.fetch,
  );

  // The questions the request sends are the questions the answers are
  // read against: one list, so a criterion cannot be offered and then
  // rejected.
  const questions = buildAssignmentQuestions(cards);
  let response: DecisionsResponse;
  try {
    response = await decide(
      {
        state: buildAssignmentState(cards),
        questions,
      },
      { env, log: deps.log, decisionName: "bundle_assignment" },
    );
  } catch (err) {
    deps.log?.("assign", "the assignment request failed; the always-on bundles stand alone", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { assignments: alwaysOnAssignment(cards), degraded: true };
  }
  deps.decideLensTelemetry?.push(decisionLensRow("bundle_assignment", response));

  const assignments: ContractAssignment[] = [];
  let degraded = false;
  cards.forEach((card, index) => {
    const question = questions[questionId(index)];
    const offered =
      question?.type === "choice" ? Object.keys(question.criteria) : [];
    const answer = response.answers[questionId(index)];
    const reading = readAssignmentAnswer(answer, offered, env);
    if (reading.degraded) degraded = true;
    if (reading.reason) {
      deps.log?.("assign", reading.reason, {
        contract: card.contract,
        kind: card.kind,
        probability: answerProbability(answer),
      });
    }
    assignments.push(assign(card, reading.selected, reading.degraded));
  });
  return { assignments, degraded };
}
