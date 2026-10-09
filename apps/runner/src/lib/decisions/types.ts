// Decisions API request/response shapes (BOOP-336).
//
// Mirrors `POST https://openrouter.ai/api/alpha/decisions` as
// OpenRouter documents it (DecisionsRequest / DecisionsResponse
// in their OpenAPI spec). Three primitives, discriminated on
// `type`:
//
//   choice  a key into a set we defined  → choice + probabilities + confidence
//   noul   a yes/no proposition         → noul (probability of yes)
//   score  a position on an ordered set → score + probabilities + legend + confidence
//
// Two shapes in the docs differ from the general case and are
// load-bearing here:
//
//   - `noul` answers carry ONLY `{ type, noul }`. There is no
//     `confidence` and no `probabilities` map. A threshold on a
//     noul is a threshold on `noul` itself.
//   - `choice.probabilities`, `choice.confidence` and the `score`
//     equivalents are all optional. Callers must handle their
//     absence rather than assume them.
//
// Every question in a request is evaluated independently against
// the same `state`, which is what lets one request carry one
// question per finding (see BOOP-338).
//
// No `any`, no guessed fields: the repo is strict TypeScript with
// `noUncheckedIndexedAccess`.

/**
 * Criteria may be a plain string, or structured guidance as a
 * JSON object / array. The runner only ever sends strings; the
 * union is here because the wire format accepts the others.
 */
export type DecisionCriteria = string | Record<string, unknown> | unknown[];

/** A yes/no question. `criteria` is optional and, when present, requires both keys. */
export type NoulQuestion = {
  type: "noul";
  instructions: string;
  criteria?: { true: DecisionCriteria; false: DecisionCriteria };
};

/** A pick-one question. `criteria` is required — it is the set we chose from. */
export type ChoiceQuestion = {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
};

/** An ordered-scale question. `criteria` is required and ordered low → high. */
export type ScoreQuestion = {
  type: "score";
  instructions: string;
  criteria: string[];
};

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

/** The content under evaluation: a string, an object, or an array. */
export type DecisionState = string | Record<string, unknown> | unknown[];

/** Provider routing preferences. Deliberately minimal — see policy.ts for why. */
export type DecisionProviderPreferences = {
  order?: string[];
  only?: string[];
  ignore?: string[];
  sort?: string;
  dataCollection?: "deny" | "allow";
  requireParameters?: boolean;
};

export type DecisionsRequest = {
  model: string;
  state: DecisionState;
  questions: Record<string, DecisionQuestion>;
  provider?: DecisionProviderPreferences;
  /**
   * Groups related requests for OpenRouter Broadcast observability;
   * never forwarded to the provider. Max 256 chars.
   */
  session_id?: string;
  user?: string;
};

/** `noul` answers are a bare probability. No confidence, no probabilities map. */
export type NoulAnswer = {
  type: "noul";
  noul: number;
};

export type ChoiceAnswer = {
  type: "choice";
  choice: string;
  /** Per-option probabilities. Omitted when the answer carries no distribution. */
  probabilities?: Record<string, number>;
  /** Concentration of the distribution. Omitted alongside `probabilities`. */
  confidence?: number;
};

export type ScoreAnswer = {
  type: "score";
  /** Probability-weighted position; fractional (the docs show 1.99). */
  score: number;
  probabilities?: Record<string, number>;
  /** Maps the criteria index back to the criterion text we sent. */
  legend?: Record<string, DecisionCriteria>;
  confidence?: number;
};

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export type DecisionUsage = {
  input_tokens: number;
  output_tokens: number;
  /** Absent on some responses; the dashboard row defaults it to 0. */
  cost?: number;
};

export type DecisionsResponse = {
  answers: Record<string, DecisionAnswer>;
  id?: string;
  /**
   * The dated snapshot the provider actually served, e.g.
   * `typesafe/jev-1.13-20260917`. Optional: the provider names it,
   * and a response that does not is still a valid set of answers.
   * It is observability, not part of the answer contract, so
   * `decisionLensRow` marks the row unconfirmed rather than the
   * parse discarding answers that parsed.
   */
  model?: string;
  /**
   * The model id this request actually sent. NOT from the wire —
   * `callDecisions` attaches it from the resolved `deps.model`,
   * which is the only place that knows what went out after
   * `resolveDecider`'s per-call precedence has been applied. A
   * call site must not pass this in by hand: recording the
   * run-wide pin for a request that named another model is the
   * one way this field can be wrong. Absent on a response
   * assembled without the client (the `Deps.decide` test seam).
   */
  requestedModel?: string;
  provider?: string;
  usage: DecisionUsage;
};

/** The error envelope every non-2xx response carries. */
export type DecisionsErrorBody = {
  error: { code?: number; message?: string };
};