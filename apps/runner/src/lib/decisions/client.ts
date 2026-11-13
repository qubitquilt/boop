// Decisions API client (BOOP-90).
//
// One POST to `https://openrouter.ai/api/alpha/decisions` through
// `deps.fetch`. Same account, same key, same host as the chat
// path, so this adds no secret and no manifest entry —
// `openrouter.ai` is already in the runner's egress allowlist
// (apps/k8s/base/network-policy.yaml).
//
// Three properties distinguish this from `callOpenRouter`:
//
//   - No agent loop, no tools, no thinking tokens to burn. A
//     decision is one HTTP round trip, so the ceiling is 5s, not
//     the 30-120s the chat call sites carry.
//   - Circuit breakers. The endpoint is `/api/alpha`; one bad
//     ten minutes must not add forty failed calls to a single run.
//     Three failures on one decision open that decision's own
//     breaker, which short-circuits only that decision (BOOP-483);
//     three 401/402/403s with no success between them — the
//     failures that mean the account or the endpoint is dead —
//     open the run-wide breaker, which short-circuits every
//     decision for the rest of the Job.
//     - A decision's counter clears on that decision's own
//       success; the run-wide counter clears on any success, even
//       one already in flight when the breaker opened.
//     - One call is one outcome: a call that retries twice before
//       failing counts one failure, not one per attempt, and the
//       run-wide counter reads the terminal attempt's status only.
//       This is final (BOOP-485): a transient 402 that ends in a 5xx
//       feeds only that decision's breaker. Intermediate statuses
//       must not disable healthy decisions when the final failure
//       is non-auth. A terminal 402 still feeds both breakers, even
//       for an in-flight hold: repeated unresolved budget contention
//       must also bound the run's failed decision calls.
//     - The isolation has a price: a 5xx outage spends each enabled
//       decision's own three failed calls (each within its retry
//       budget) before that decision's breaker opens — non-auth
//       failures feed no run-wide counter.
//   - Retry 429 and 5xx (including 524/529), plus only a 402 whose
//     body identifies an in-flight budget hold and supplies a usable
//     Retry-After. Permanent and unknown 402s fail immediately.
//     Retries share one wall-clock budget, not one per attempt.

import type { Deps, FetchLike, LensTelemetry } from "../../types.ts";
import { buildAppIdentity, broadcastSessionId } from "../llm/identity.ts";
import { startEventSpan, type EventContext } from "../run_events.ts";
import { DECISION_POLICY, type DecisionName } from "./policy.ts";
import type {
  DecisionAnswer,
  DecisionCriteria,
  DecisionQuestion,
  DecisionsRequest,
  DecisionsResponse,
} from "./types.ts";

/** The endpoint is alpha; the model id is pinned, not latest-tracking. */
export const DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
export const DEFAULT_DECISION_MODEL = "typesafe/jev-1.13";

/**
 * One round trip, no thinking tokens. The chat call sites need
 * 30-120s because a model may reason for most of the budget; a
 * decision call does not, so a generous ceiling here would only
 * delay the fail-forward path.
 */
const DECISION_TIMEOUT_MS = 5_000;

/**
 * Wall-clock budget for the whole retry loop, not per attempt. A
 * 5xx burst burns it in one or two tries and the caller takes its
 * fallback; a lone 429 gets its backoff.
 *
 * It is a ceiling: the loop stops when the budget is spent, and a
 * request that would start with none of it left is not started
 * (BOOP-455). Exported because it is also the worst-case cost of
 * ONE decision call, which the STE polisher's budget gate counts:
 * the meaning check follows every successful rewrite, so an armed
 * check adds this much to each attempt.
 */
export const DECISION_RETRY_BUDGET_MS = 20_000;

const DECISION_RETRY_INITIAL_MS = 500;
const DECISION_RETRY_MAX_MS = 4_000;

/**
 * Failures that open a breaker. A per-decision counter clears on that
 * decision's own success; the run-wide auth counter clears on any
 * success, and a non-auth failure between two auth failures does not
 * reset it. Not overridable per call: the breaker is per process, so
 * a threshold that moved mid-Job would be a different breaker.
 */
const DECISION_BREAKER_THRESHOLD = 3;

/**
 * The failures that mean the account or endpoint is dead rather
 * than one decision being flaky: a bad key (401), an exhausted
 * account (402 — the 2026-08-29 cascade), or a forbidden caller
 * (403). They count toward the run-wide breaker on top of the
 * failing decision's own breaker; every other status counts only
 * toward the decision that failed.
 */
const AUTH_FAILURE_STATUS = new Set([401, 402, 403]);

type BreakerState = {
  consecutiveFailures: number;
  open: boolean;
};

/**
 * Per-decision breaker state, keyed by decision name. Module-level
 * because the Job is the process: one run, one set of breakers,
 * mirroring `ArtifactState` (`artifacts.ts:268`). A fresh Job
 * starts fresh because it is a fresh process.
 *
 * A call that names no decision (`decisionName` unset — direct
 * `callDecisions` callers, tests) shares one fallback key, which is
 * the single global breaker this map replaced. Every pipeline call
 * site names its decision, so the fallback exists for safety, not
 * for the pipeline.
 */
const decisionBreakers = new Map<string, BreakerState>();

/** The fallback key for a call that does not name its decision. */
const UNSPECIFIED_DECISION_KEY = "unnamed";

/**
 * Which breaker short-circuited a call. A discriminated union rather
 * than a bare string, so the fallback key stays private: renaming
 * `UNSPECIFIED_DECISION_KEY` or naming a decision after it cannot
 * change what callers switch on. `DecisionCallError.breaker` carries
 * it; `breakerLabel` is the only place the fallback spelling escapes,
 * into the message.
 */
export type BreakerRef =
  | { kind: "run-wide" }
  | { kind: "decision"; name: DecisionName }
  | { kind: "fallback" };

function breakerLabel(breaker: BreakerRef): string {
  // A switch with no default: adding a BreakerRef kind fails
  // compilation here instead of silently labeling it as the fallback
  // key.
  switch (breaker.kind) {
    case "decision":
      return breaker.name;
    case "run-wide":
      return "run-wide";
    case "fallback":
      return UNSPECIFIED_DECISION_KEY;
  }
}

/**
 * The account-or-endpoint breaker. Only 401/402/403 count toward
 * it; any success resets it, because a success is evidence the
 * account is alive.
 */
const runWideBreaker: BreakerState = { consecutiveFailures: 0, open: false };

/** Test seam: reset every breaker so one test's failures do not leak. */
export function resetDecisionBreaker(): void {
  decisionBreakers.clear();
  runWideBreaker.consecutiveFailures = 0;
  runWideBreaker.open = false;
}

function breakerKey(
  decisionName?: DecisionName,
): DecisionName | typeof UNSPECIFIED_DECISION_KEY {
  return decisionName ?? UNSPECIFIED_DECISION_KEY;
}

/**
 * Which breaker is open, or null while calls can go out. The name
 * lands in the error the call site logs: "run-wide" is an account
 * or endpoint problem; a decision name is one flaky question.
 */
function openBreaker(decisionName?: DecisionName): BreakerRef | null {
  if (runWideBreaker.open) return { kind: "run-wide" };
  if (decisionBreakers.get(breakerKey(decisionName))?.open) {
    return decisionName !== undefined
      ? { kind: "decision", name: decisionName }
      : { kind: "fallback" };
  }
  return null;
}

function recordSuccess(decisionName?: DecisionName): void {
  // A success is evidence the account and endpoint are alive, so it
  // clears the run-wide breaker — the same clearing a success did
  // when the breaker was one global counter (a call still in flight
  // when the breaker opened can succeed and reopen it).
  runWideBreaker.consecutiveFailures = 0;
  runWideBreaker.open = false;
  const state = decisionBreakers.get(breakerKey(decisionName));
  if (state) {
    state.consecutiveFailures = 0;
    state.open = false;
  }
}

function recordFailure(decisionName?: DecisionName, status?: number): void {
  const key = breakerKey(decisionName);
  const state = decisionBreakers.get(key) ?? {
    consecutiveFailures: 0,
    open: false,
  };
  decisionBreakers.set(key, state);
  state.consecutiveFailures += 1;
  if (state.consecutiveFailures >= DECISION_BREAKER_THRESHOLD) {
    state.open = true;
  }
  if (status !== undefined && AUTH_FAILURE_STATUS.has(status)) {
    runWideBreaker.consecutiveFailures += 1;
    if (runWideBreaker.consecutiveFailures >= DECISION_BREAKER_THRESHOLD) {
      runWideBreaker.open = true;
    }
  }
}

/**
 * 402 needs body classification in readError, not status-only retries.
 * Other 4xx errors except 429 are caller errors; retrying cannot fix them.
 */
const RETRYABLE_STATUS = new Set([429, 524, 529]);

function isRetryable(status: number): boolean {
  return RETRYABLE_STATUS.has(status) || (status >= 500 && status < 600);
}

export class DecisionCallError extends Error {
  readonly status?: number;
  /**
   * Which breaker short-circuited the call, when this error is the
   * breaker's. Absent on every other failure. The union keeps the
   * internal fallback key out of the public contract.
   */
  readonly breaker?: BreakerRef;

  constructor(
    message: string,
    options: { status?: number; breaker?: BreakerRef } = {},
  ) {
    super(message);
    this.name = "DecisionCallError";
    this.status = options.status;
    this.breaker = options.breaker;
  }
}

function backoffDelay(attempt: number): number {
  const base = Math.min(
    DECISION_RETRY_INITIAL_MS * 2 ** attempt,
    DECISION_RETRY_MAX_MS,
  );
  // Apply the same curve from the FIRST retry: base 500ms, doubling
  // to 4s, with +/-1s jitter clamped at zero. The first delay is
  // [0, 1500)ms, not a guaranteed 500ms minimum. Preserve this
  // SDK-style jitter policy rather than silently changing its range.
  const jitter = Math.random() * 2_000 - 1_000; // NOSONAR: retry jitter is not security-sensitive; tests mock Math.random
  return Math.max(0, base + jitter);
}

/**
 * Narrow an unknown JSON value to a typed answer.
 *
 * The per-question `type` discriminant is what makes a malformed
 * answer detectable: the request names the primitive, so an answer
 * whose `type` disagrees is not a usable value. Throwing here is
 * deliberate — the caller has a fail-forward path, and returning a
 * partially-populated answer would let an unvalidated value reach a
 * verdict.
 */
function parseAnswer(id: string, expected: DecisionQuestion, raw: unknown): DecisionAnswer {
  if (!raw || typeof raw !== "object") {
    throw new DecisionCallError(
      `decisions: answer "${id}" is not an object`,
    );
  }
  const answer = raw as Record<string, unknown>;
  if (answer.type !== expected.type) {
    throw new DecisionCallError(
      `decisions: answer "${id}" has type ${String(answer.type)}, expected ${expected.type}`,
    );
  }
  if (expected.type === "noul") {
    if (typeof answer.noul !== "number" || !Number.isFinite(answer.noul)) {
      throw new DecisionCallError(
        `decisions: noul answer "${id}" has no numeric noul`,
      );
    }
    return { type: "noul", noul: answer.noul };
  }
  if (expected.type === "choice") {
    if (typeof answer.choice !== "string") {
      throw new DecisionCallError(
        `decisions: choice answer "${id}" has no string choice`,
      );
    }
    return {
      type: "choice",
      choice: answer.choice,
      ...(isProbabilityMap(answer.probabilities)
        ? { probabilities: answer.probabilities }
        : {}),
      ...(typeof answer.confidence === "number"
        ? { confidence: answer.confidence }
        : {}),
    };
  }
  if (typeof answer.score !== "number" || !Number.isFinite(answer.score)) {
    throw new DecisionCallError(
      `decisions: score answer "${id}" has no numeric score`,
    );
  }
  return {
    type: "score",
    score: answer.score,
    ...(isProbabilityMap(answer.probabilities)
      ? { probabilities: answer.probabilities }
      : {}),
    ...(isLegend(answer.legend) ? { legend: answer.legend } : {}),
    ...(typeof answer.confidence === "number"
      ? { confidence: answer.confidence }
      : {}),
  };
}

function isProbabilityMap(value: unknown): value is Record<string, number> {
  return isRecord(value, (v) => typeof v === "number");
}

/**
 * `legend` maps the criteria index back to the criterion text we
 * sent, so it holds criteria — not numbers. Reusing the
 * probability guard here would silently drop every legend.
 */
function isLegend(value: unknown): value is Record<string, DecisionCriteria> {
  return isRecord(
    value,
    (v) => typeof v === "string" || Array.isArray(v) || isRecord(v, () => true),
  );
}

function isRecord(value: unknown, ok: (v: unknown) => boolean): value is Record<string, never> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(ok);
}

/**
 * Parse the response envelope. Every requested question must be
 * present with the right primitive — a response missing a question
 * is not a partial success, because the caller decides per question
 * whether a missing answer is a fallback and it cannot make that
 * call if the failure looks like a transport problem.
 */
export function parseDecisionsResponse(
  body: unknown,
  questions: Record<string, DecisionQuestion>,
): DecisionsResponse {
  if (!body || typeof body !== "object") {
    throw new DecisionCallError("decisions: response is not an object");
  }
  const raw = body as Record<string, unknown>;
  if (!raw.answers || typeof raw.answers !== "object") {
    throw new DecisionCallError("decisions: response has no answers");
  }
  const rawAnswers = raw.answers as Record<string, unknown>;
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    if (!(id in rawAnswers)) {
      throw new DecisionCallError(`decisions: response is missing answer "${id}"`);
    }
    answers[id] = parseAnswer(id, question, rawAnswers[id]);
  }
  const usageRaw = (raw.usage ?? {}) as Record<string, unknown>;
  const usage = {
    input_tokens: typeof usageRaw.input_tokens === "number" ? usageRaw.input_tokens : 0,
    output_tokens: typeof usageRaw.output_tokens === "number" ? usageRaw.output_tokens : 0,
    ...(typeof usageRaw.cost === "number" ? { cost: usageRaw.cost } : {}),
  };
  // `model` is observability, not part of the answer contract. A
  // provider that stops naming the dated snapshot still returned
  // usable answers, so the response keeps whatever it said and
  // `decisionLensRow` marks the row unconfirmed — failing the
  // parse here would turn a telemetry gap into every call site's
  // unavailable path.
  return {
    answers,
    ...(typeof raw.model === "string" && raw.model !== "" ? { model: raw.model } : {}),
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(typeof raw.provider === "string" ? { provider: raw.provider } : {}),
    usage,
  };
}

export type CallDecisionsDeps = {
  runEvents?: EventContext;
  fetch?: FetchLike;
  env: Record<string, string | undefined>;
  model?: string;
  /**
   * Which decision this request serves — the same name the call
   * site records on its `decisions:<name>` lens row. Keys the
   * per-decision circuit breaker, so three failures on one question
   * disable only that question, and selects the decision's policy
   * model when nothing above it names one. A call that names none
   * shares the fallback breaker and gets the module default model.
   */
  decisionName?: DecisionName;
  /** Groups this run's decisions in OpenRouter Broadcast. */
  sessionId?: string | null;
  timeoutMs?: number;
  retryBudgetMs?: number;
  /** Test seam for observing backoff without real sleeps. */
  sleep?: (ms: number) => Promise<void>;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  /** #1004: refuse the Decisions API path; #1003 does not record its responses. */
  replay?: import("../replay.ts").ReplayRuntime;
};

/**
 * Ask every question in one request and return the typed answers.
 *
 * Throws `DecisionCallError` when the key is missing, the breaker
 * is open, the response is malformed, or every retryable attempt
 * failed. Call sites have a fail-forward path; this function does not
 * invent one.
 */
export async function callDecisions(
  req: Omit<DecisionsRequest, "model">,
  deps: CallDecisionsDeps,
): Promise<DecisionsResponse> {
  if (deps.replay) {
    return deps.replay.decision({
      decision: deps.decisionName ?? null,
      questions: req.questions,
      state: req.state,
      model: deps.model ?? null,
    });
  }
  const apiKey = deps.env?.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new DecisionCallError("callDecisions: OPENROUTER_API_KEY is not set");
  }
  // The fallback breaker exists for direct callers and tests that
  // name no decision; every pipeline call site names one. A call
  // without a name silently shares the "unnamed" breaker, so make
  // that visible when the caller can hear it.
  if (deps.decisionName === undefined) {
    deps.log?.("decisions", "decisionName unset; sharing the fallback breaker");
  }
  const openBreakerRef = openBreaker(deps.decisionName);
  if (openBreakerRef !== null) {
    throw new DecisionCallError(
      `callDecisions: breaker open (${breakerLabel(openBreakerRef)}); skipping request`,
      { breaker: openBreakerRef },
    );
  }
  const fetchImpl = deps.fetch;
  if (!fetchImpl) {
    throw new DecisionCallError("callDecisions: `fetch` is required");
  }
  // Model precedence: the call's own `model`, then the decision's
  // policy row (BOOP-483), then the module default. The policy step
  // lives here and not in `resolveDecider` so a direct caller that
  // names a decision gets the same routing the wrapper provides.
  const policyModel =
    deps.decisionName !== undefined
      ? DECISION_POLICY[deps.decisionName].model
      : undefined;
  const model = deps.model || policyModel || DEFAULT_DECISION_MODEL;
  // session_id is capped at 256 chars by the API and is only ever a
  // grouping label, so a truncation is harmless. broadcastSessionId
  // is the shared guard: the chat path applies the identical
  // empty-string/256-char rule through the same helper.
  const sessionId = broadcastSessionId(deps.sessionId);
  const body: DecisionsRequest = {
    ...req,
    model,
    ...(sessionId ? { session_id: sessionId } : {}),
  };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  // Same app identity the chat path sends (HTTP-Referer /
  // X-OpenRouter-Title / X-OpenRouter-Categories). buildAppIdentity
  // drops empty values so a half-configured cluster does not ship a
  // blank header.
  const identity = buildAppIdentity(deps.env);
  if (identity.httpReferer) headers["HTTP-Referer"] = identity.httpReferer;
  if (identity.appTitle) headers["X-OpenRouter-Title"] = identity.appTitle;
  if (identity.appCategories) {
    headers["X-OpenRouter-Categories"] = identity.appCategories;
  }

  const budgetMs = deps.retryBudgetMs ?? DECISION_RETRY_BUDGET_MS;
  const timeoutMs = deps.timeoutMs ?? DECISION_TIMEOUT_MS;
  const startedAt = Date.now();
  let attempt = 0;
  // Assigned on every non-success path below before it is read; the
  // initializer only satisfies the compiler and names the message a
  // caller sees if the loop is ever restructured.
  let lastError = new DecisionCallError("decisions: retry budget exhausted", {
    status: 500,
  });

  // The first attempt always runs: `retryBudgetMs: 0` means "one
  // attempt, no retries", matching how BOOP_OPENROUTER_RETRY_WINDOW_MS
  // reads elsewhere in the runner. Only retries are budget-bounded.
  for (;;) {
    const elapsed = Date.now() - startedAt;
    const remaining = budgetMs - elapsed;

    // The budget is a CEILING: a retry that would start with no
    // budget left is not started at all. The first attempt always
    // runs (`retryBudgetMs: 0` means "one attempt, no retries",
    // matching how BOOP_OPENROUTER_RETRY_WINDOW_MS reads elsewhere
    // in the runner), so the guard skips it.
    if (attempt > 0 && remaining <= 0) {
      recordFailure(deps.decisionName, lastError.status);
      throw lastError;
    }

    // One attempt. Every failure — HTTP status, transport error,
    // malformed body — lands in `outcome` with a retry decision
    // already made, so there is exactly one place that decides
    // whether to try again.
    const eventSpan = startEventSpan(deps.runEvents, "model_call", "decisions");
    const outcome = await attemptOnce(
      fetchImpl,
      headers,
      body,
      timeoutMs,
      remaining > 0 ? remaining : timeoutMs,
    );
    if (outcome.ok) {
      eventSpan?.transition("passed", {
        model: outcome.response.model,
        input_tokens: outcome.eventUsage?.input_tokens,
        output_tokens: outcome.eventUsage?.output_tokens,
        cost_usd: outcome.eventUsage?.cost,
      });
      recordSuccess(deps.decisionName);
      // Stamp the id that actually went out. A response names the
      // served snapshot; when it names none, the lens row falls back
      // to this, and only this is correct after resolveDecider's
      // per-call precedence — a call site passing its own value
      // would record the run-wide pin for a request that named
      // something else.
      return { ...outcome.response, requestedModel: model };
    }

    eventSpan?.transition("failed");
    lastError = outcome.error;
    const delay = Math.max(backoffDelay(attempt), outcome.retryAfterMs ?? 0);
    // The clock is read AFTER the attempt, not before it. The
    // elapsed measured at the top of the loop is stale: a request
    // that consumed the rest of the budget would otherwise buy one
    // more attempt with the full timeout, and the call would run a
    // whole request past the budget it promised (BOOP-455 — the STE
    // polisher's budget gate counts this budget per attempt).
    const spentMs = Date.now() - startedAt;
    if (!outcome.retryable || spentMs + delay >= budgetMs) {
      recordFailure(deps.decisionName, lastError.status);
      throw lastError;
    }
    deps.log?.("decisions", "retrying decision call", {
      attempt: attempt + 1,
      status: outcome.status,
      err: lastError.message,
    });
    attempt += 1;
    if (delay > 0) {
      await (deps.sleep ?? sleep)(Math.min(delay, Math.max(budgetMs - (Date.now() - startedAt), 0)));
    }
  }
}

type AttemptOutcome =
  | { ok: true; response: DecisionsResponse; eventUsage?: { input_tokens?: number; output_tokens?: number; cost?: number } }
  | { ok: false; error: DecisionCallError; retryable: boolean; status?: number; retryAfterMs?: number };

function errorMessage(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

async function attemptOnce(
  fetchImpl: FetchLike,
  headers: Record<string, string>,
  body: DecisionsRequest,
  timeoutMs: number,
  remaining: number,
): Promise<AttemptOutcome> {
  try {
    const response = await fetchImpl(DECISIONS_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)),
    });
    if (!response.ok) return readError(response);
    // Only body-read transport errors reach the retryable catch.
    // Invalid JSON and every answer-validation error stay terminal.
    let raw: unknown;
    try {
      raw = await response.json();
    } catch (err) {
      // The outer catch marks rethrown body-read transport failures retryable.
      if (!(err instanceof SyntaxError)) throw err;
      return {
        ok: false,
        error: new DecisionCallError(`decisions: malformed response: ${err.message}`),
        retryable: false,
      };
    }
    try {
      const response = parseDecisionsResponse(raw, body.questions);
      const usage = raw && typeof raw === "object" && "usage" in raw && raw.usage && typeof raw.usage === "object"
        ? raw.usage as Record<string, unknown> : undefined;
      return {
        ok: true,
        response,
        ...(usage ? { eventUsage: {
          input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
          output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
          cost: typeof usage.cost === "number" ? usage.cost : undefined,
        } } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof DecisionCallError
          ? err
          : new DecisionCallError(`decisions: malformed response: ${errorMessage(err)}`),
        retryable: false,
      };
    }
  } catch (err) {
    if (err instanceof DecisionCallError) {
      return { ok: false, error: err, retryable: false };
    }
    // Transport-level failure (abort, DNS, socket): retryable in
    // the same way a 5xx is, bounded by the same budget.
    return {
      ok: false,
      error: new DecisionCallError(`decisions: request failed: ${errorMessage(err)}`),
      retryable: true,
    };
  }
}

async function readError(
  response: {
    status: number;
    text: () => Promise<string>;
    headers?: { get: (name: string) => string | null };
  },
): Promise<Extract<AttemptOutcome, { ok: false }>> {
  let message = `decisions: HTTP ${response.status}`;
  let inFlightBudget = false;
  try {
    const body: unknown = JSON.parse(await response.text());
    if (body && typeof body === "object" && "error" in body) {
      const error = body.error;
      if (error && typeof error === "object") {
        if ("message" in error && typeof error.message === "string" && error.message) {
          message = `decisions: ${error.message}`;
        }
        if ("metadata" in error) {
          const metadata = error.metadata;
          inFlightBudget = metadata !== null && typeof metadata === "object" &&
            "limit_source" in metadata && metadata.limit_source === "openrouter_in_flight_budget";
        }
      }
    }
  } catch {
    // Unknown or unreadable 402s fail closed, never guessed transient.
  }
  // Official limits/error docs classify via metadata.limit_source, not
  // message text. A 402 without Retry-After is not a wait-and-retry case.
  // https://openrouter.ai/docs/api/reference/limits
  const retryAfterMs = response.status === 402 && inFlightBudget
    ? Number(response.headers?.get("Retry-After")) * 1_000
    : 0;
  const transient402 = Number.isFinite(retryAfterMs) && retryAfterMs > 0;
  return {
    ok: false,
    error: new DecisionCallError(message, { status: response.status }),
    retryable: isRetryable(response.status) || transient402,
    status: response.status,
    ...(transient402 ? { retryAfterMs } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Recorded in `model` when the provider named no served snapshot. */
const MODEL_UNCONFIRMED = "unconfirmed";

/**
 * What to record in a lens row when the provider named no model:
 * the id this request asked for, marked so a reader can tell a
 * confirmed dated snapshot from a request nobody confirmed. With
 * no requested id either — a response assembled off the client,
 * as the `Deps.decide` test seam does — the bare marker. A blank is
 * the one value this row cannot use.
 */
function unconfirmedModel(requested: string | null | undefined): string {
  return requested ? `${requested} (${MODEL_UNCONFIRMED})` : MODEL_UNCONFIRMED;
}

/**
 * Build the dashboard lens row for a served decision.
 *
 * The served `model` is recorded verbatim — the response names the
 * dated snapshot the provider actually served
 * (`typesafe/jev-1.13-20260917`), so a model bump shows up on the
 * dashboard instead of passing silently. A response that named none
 * falls back to `requestedModel`, which `callDecisions` stamped from
 * the id it sent, marked unconfirmed: the answers are real, so the
 * row still reports the cost, and the mark keeps a reader from
 * reading a request as a served snapshot.
 *
 * The requested id comes off the response rather than off `Ctx` so
 * it cannot name a model this request never asked for.
 */
export function decisionLensRow(
  lens: string,
  response: DecisionsResponse,
): LensTelemetry {
  return {
    lens: `decisions:${lens}`,
    model: response.model ?? unconfirmedModel(response.requestedModel),
    provider: response.provider ?? "",
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: response.usage.cost ?? 0,
    stepCount: 0,
  };
}

/**
 * What a call site resolved from `Ctx` once, for every request it
 * routes. The run-wide defaults.
 *
 * Precedence is per field: a value in the per-call `callDeps`
 * wins over this one, and a field absent from both falls back —
 * for the model, to the decision's `model` in `DECISION_POLICY`
 * (BOOP-483), then to the module default `DEFAULT_DECISION_MODEL`.
 * So a `callDeps.model` overrides the routed pin for that single
 * call, a routed pin still applies to every call that does not
 * name one, and a policy model routes the cheap binary questions
 * that neither channel named. The policy and default steps live
 * in `callDecisions`, so a direct caller that names a decision
 * gets the same routing. Neither channel is discarded silently.
 */
export type DeciderConfig = {
  model?: string | null;
  sessionId?: string | null;
};

/**
 * Resolve the decision function for a call site: the injected test
 * seam when present, the real client otherwise. Mirrors the lazy
 * import `classify.ts` uses for `callOpenRouter`, so the client is
 * not pulled into a run that never makes a decision.
 */
export async function resolveDecider(
  deps: Pick<Deps, "decide" | "runEvents" | "replay">,
  config: DeciderConfig,
  fetchImpl?: FetchLike,
): Promise<(
  req: Omit<DecisionsRequest, "model">,
  callDeps?: Partial<CallDecisionsDeps>,
) => Promise<DecisionsResponse>> {
  if (deps.decide && !deps.replay) return deps.decide;
  const fetchForCall = fetchImpl ?? ((globalThis.fetch as FetchLike | undefined) ?? undefined);
  const envForCall = process.env as Record<string, string | undefined>;
  // Precedence is `callDeps`, then `config`, then — inside
  // `callDecisions` — the decision's policy row, then the module
  // default, documented on DeciderConfig. `config` is what the call
  // site resolved from Ctx; `callDeps` is what this one call asks
  // for, so a call that names a model overrides the routed pin for
  // that call only. The decision's `model` in `DECISION_POLICY`
  // sits below the routed pin (BOOP-483): a per-decision routing
  // choice loses to anything a call or the run named. The reverse
  // order would discard a type-legal argument with no error and no
  // log, which is the bug the precedence replaced.
  return (req, callDeps = {}) =>
    callDecisions(req, {
      ...callDeps,
      runEvents: deps.runEvents,
      replay: callDeps.replay ?? deps.replay,
      fetch: callDeps.fetch ?? fetchForCall,
      env: callDeps.env ?? envForCall,
      // `||`, not `??`, so an empty-string model is treated as unset
      // here exactly as it is in `callDecisions`: a per-call "" can
      // never shadow the routed pin, and both layers agree on what
      // "absent" means.
      model: callDeps.model || config.model || undefined,
      sessionId: callDeps.sessionId ?? config.sessionId ?? null,
    });
}

