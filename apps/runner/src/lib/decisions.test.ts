import { test, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import {
  callDecisions,
  parseDecisionsResponse,
  decisionLensRow,
  resetDecisionBreaker,
  resolveDecider,
  DecisionCallError,
  DEFAULT_DECISION_MODEL,
  DECISIONS_URL,
  type CallDecisionsDeps,
} from "./decisions/client.ts";
import {
  DECISION_POLICY,
  answerProbability,
  clearsThreshold,
  isDecisionEnabled,
  decisionEnvKey,
  minConfidenceFor,
  type DecisionName,
} from "./decisions/policy.ts";
import type { DecisionQuestion } from "./decisions/types.ts";

type Captured = { url: string; opts: Record<string, unknown> };

/** A fake fetch that records the request and replays queued responses. */
function fakeFetch(
  responses: Array<({ status: number; retryAfter?: string } & ({ body: unknown } | { rawBody: string })) | { throws: string }>,
): { fetch: CallDecisionsDeps["fetch"]; calls: Captured[] } {
  const calls: Captured[] = [];
  let i = 0;
  const fn = (async (url: string, opts: Record<string, unknown>) => {
    calls.push({ url, opts });
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (!next) throw new Error("no queued response");
    if ("throws" in next) throw new Error(next.throws);
    const body = "rawBody" in next ? next.rawBody : JSON.stringify(next.body);
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: new Headers(next.retryAfter === undefined ? {} : { "Retry-After": next.retryAfter }),
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  }) as NonNullable<CallDecisionsDeps["fetch"]>;
  return { fetch: fn, calls };
}

/**
 * A fetch that never answers: only the abort signal ends it. The
 * request therefore consumes its whole timeout, which is what makes
 * the retry budget the only thing bounding the call.
 */
function hangingFetch(): { fetch: CallDecisionsDeps["fetch"]; calls: Captured[] } {
  const calls: Captured[] = [];
  const fn = (async (url: string, opts: Record<string, unknown>) => {
    calls.push({ url, opts });
    const signal = opts.signal as AbortSignal | undefined;
    await new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
    throw new Error("unreachable");
  }) as NonNullable<CallDecisionsDeps["fetch"]>;
  return { fetch: fn, calls };
}

const CHOICE_Q: Record<string, DecisionQuestion> = {
  team: { type: "choice", instructions: "Which team owns this?", criteria: { a: "Team A", b: "Team B" } },
};
const NOUL_Q: Record<string, DecisionQuestion> = {
  is_bug: { type: "noul", instructions: "Is this a bug?" },
};

const SCORE_Q: Record<string, DecisionQuestion> = {
  urgency: { type: "score", instructions: "How urgent?", criteria: ["low", "high"] },
};

function deps(fetchImpl: CallDecisionsDeps["fetch"], over: Partial<CallDecisionsDeps> = {}): CallDecisionsDeps {
  return {
    fetch: fetchImpl,
    env: { OPENROUTER_API_KEY: "sk-test" },
    retryBudgetMs: 0,
    ...over,
  };
}

/**
 * Pin a policy model for one test and restore the shared row as it
 * was found. `delete` would drop a key another test saved, so the
 * restore puts the prior value back, including "was unset".
 */
function setPolicyModel(name: DecisionName, model: string): () => void {
  const saved = DECISION_POLICY[name].model;
  DECISION_POLICY[name].model = model;
  return () => {
    if (saved === undefined) delete DECISION_POLICY[name].model;
    else DECISION_POLICY[name].model = saved;
  };
}

beforeEach(() => {
  resetDecisionBreaker();
});

// --- request shape -------------------------------------------------------

test("the request round-trips method, path, auth, model, state and questions", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "typesafe/jev-1.13-20260917", usage: { input_tokens: 10, output_tokens: 2, cost: 0.0001 } } },
  ]);
  const state = { title: "fix thing", files: ["a.ts"], shortstat: "1 file changed" };
  const questions = CHOICE_Q;

  await callDecisions({ state, questions }, deps(fetch, { model: "typesafe/jev-1.13", sessionId: "job-1" }));

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.url, DECISIONS_URL);
  assert.equal(call.opts.method, "POST");
  const headers = call.opts.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer sk-test");
  assert.equal(headers["Content-Type"], "application/json");
  const body = JSON.parse(call.opts.body as string);
  assert.equal(body.model, "typesafe/jev-1.13");
  assert.equal(body.session_id, "job-1");
  assert.deepEqual(body.state, state);
  assert.deepEqual(body.questions, questions);
});

test("the app identity headers ride along and empty values are dropped", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, {
      env: {
        OPENROUTER_API_KEY: "sk-test",
        OPENROUTER_HTTP_REFERER: "https://qubitquilt.dev/boop",
        OPENROUTER_APP_TITLE: "BoopPr",
        // Unset: must not produce a blank header.
        OPENROUTER_APP_CATEGORIES: "",
      },
    }),
  );
  const headers = calls[0]!.opts.headers as Record<string, string>;
  assert.equal(headers["HTTP-Referer"], "https://qubitquilt.dev/boop");
  assert.equal(headers["X-OpenRouter-Title"], "BoopPr");
  assert.equal(headers["X-OpenRouter-Categories"], undefined);
});

test("the default model is used when the caller pins none", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch));
  assert.equal(
    JSON.parse(calls[0]!.opts.body as string).model,
    DEFAULT_DECISION_MODEL,
  );
});

test("a long session id is truncated to the API's 256-char limit", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { sessionId: "x".repeat(400) }));
  assert.equal((JSON.parse(calls[0]!.opts.body as string).session_id as string).length, 256);
});

// --- auth ----------------------------------------------------------------

test("a missing API key throws the sdk.ts message shape and sends nothing", async () => {
  const { fetch, calls } = fakeFetch([]);
  await assert.rejects(
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { env: {} })),
    /OPENROUTER_API_KEY is not set/,
  );
  assert.equal(calls.length, 0, "no unauthenticated request may be sent");
});

// --- the routed client (resolveDecider) ----------------------------------

test("the routed client sends the resolved config's model and session id", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, { model: "pinned/model", sessionId: "job-9" }, fetch);
  await call({ state: "s", questions: CHOICE_Q }, { env: { OPENROUTER_API_KEY: "sk-test" } });

  const body = JSON.parse(calls[0]!.opts.body as string);
  assert.equal(body.model, "pinned/model");
  assert.equal(body.session_id, "job-9");
});

test("the routed client honors a per-call model and session id over the config", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, { model: "pinned/model", sessionId: "job-9" }, fetch);
  await call(
    { state: "s", questions: CHOICE_Q },
    {
      env: { OPENROUTER_API_KEY: "sk-test" },
      model: "per-call/model",
      sessionId: "per-call-session",
    },
  );

  const body = JSON.parse(calls[0]!.opts.body as string);
  assert.equal(body.model, "per-call/model", "a caller-passed model must not be discarded");
  assert.equal(body.session_id, "per-call-session");
});

test("a per-call override lasts one call; the routed config still applies after it", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, { model: "pinned/model", sessionId: "job-9" }, fetch);
  const req = { state: "s", questions: CHOICE_Q };
  await call(req, { env: { OPENROUTER_API_KEY: "sk-test" }, model: "per-call/model" });
  await call(req, { env: { OPENROUTER_API_KEY: "sk-test" } });

  assert.equal(JSON.parse(calls[0]!.opts.body as string).model, "per-call/model");
  assert.equal(
    JSON.parse(calls[1]!.opts.body as string).model,
    "pinned/model",
    "the override is per call, not a mutation of the routed config",
  );
});

test("the routed client falls back to the built-in model when neither config nor call sets one", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, {}, fetch);
  await call({ state: "s", questions: CHOICE_Q }, { env: { OPENROUTER_API_KEY: "sk-test" } });

  const body = JSON.parse(calls[0]!.opts.body as string);
  assert.equal(body.model, DEFAULT_DECISION_MODEL);
  assert.equal(body.session_id, undefined, "no session id means no session_id field");
});

// --- response parsing ----------------------------------------------------

test("each primitive parses into its typed arm", async () => {
  const { fetch } = fakeFetch([
    {
      status: 200,
      body: {
        answers: {
          team: { type: "choice", choice: "b", probabilities: { a: 0.16, b: 0.84 }, confidence: 0.75 },
          is_bug: { type: "noul", noul: 0.96 },
          urgency: { type: "score", score: 1.99, probabilities: { "0": 0, "1": 0.99 }, legend: { "0": "low", "1": "high" }, confidence: 0.99 },
        },
        model: "typesafe/jev-1.13-20260917",
        provider: "TypeSafe",
        usage: { input_tokens: 476, output_tokens: 70, cost: 0.000019992 },
      },
    },
  ]);
  const res = await callDecisions(
    { state: "s", questions: { ...CHOICE_Q, ...NOUL_Q, ...SCORE_Q } },
    deps(fetch),
  );
  assert.deepEqual(res.answers.team, { type: "choice", choice: "b", probabilities: { a: 0.16, b: 0.84 }, confidence: 0.75 });
  assert.deepEqual(res.answers.is_bug, { type: "noul", noul: 0.96 });
  assert.equal(res.answers.urgency?.type, "score");
  assert.equal(res.usage.cost, 0.000019992);
  assert.equal(res.provider, "TypeSafe");
});

test("a choice answer with no probabilities/confidence still parses", () => {
  const parsed = parseDecisionsResponse(
    { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } },
    CHOICE_Q,
  );
  assert.deepEqual(parsed.answers.team, { type: "choice", choice: "a" });
});

test("a noul answer is only the scalar — no confidence is invented", () => {
  const parsed = parseDecisionsResponse(
    { answers: { is_bug: { type: "noul", noul: 0.4 } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } },
    NOUL_Q,
  );
  assert.deepEqual(parsed.answers.is_bug, { type: "noul", noul: 0.4 });
});

test("a malformed answer throws rather than yielding a partial object", () => {
  const cases: Array<[string, unknown, Record<string, DecisionQuestion>]> = [
    ["missing answer", { answers: {}, model: "m", usage: { input_tokens: 1, output_tokens: 1 } }, CHOICE_Q],
    ["wrong discriminant", { answers: { team: { type: "noul", noul: 0.5 } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } }, CHOICE_Q],
    ["missing choice", { answers: { team: { type: "choice" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } }, CHOICE_Q],
    ["non-numeric noul", { answers: { is_bug: { type: "noul", noul: "yes" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } }, NOUL_Q],
    ["no answers envelope", { model: "m", usage: { input_tokens: 1, output_tokens: 1 } }, CHOICE_Q],
    ["not an object", "nope", CHOICE_Q],
  ];
  for (const [label, body, questions] of cases) {
    assert.throws(() => parseDecisionsResponse(body, questions), DecisionCallError, label);
  }
});

test("usage defaults to zero when the provider omits it", () => {
  const parsed = parseDecisionsResponse(
    { answers: { team: { type: "choice", choice: "a" } }, model: "m" },
    CHOICE_Q,
  );
  assert.deepEqual(parsed.usage, { input_tokens: 0, output_tokens: 0 });
});

// --- retry ---------------------------------------------------------------

// Official OpenRouter limits example: classification lives in metadata,
// never in the human-readable message or an invented string error code.
const IN_FLIGHT_402 = {
  error: {
    code: 402,
    message: "Retry after in-flight requests settle",
    metadata: { reason: "in_flight_budget_exhausted", limit_source: "openrouter_in_flight_budget" },
  },
};

function retryClock(t: TestContext, random = 0.5) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  t.mock.method(Math, "random", () => random);
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    t.mock.timers.tick(ms);
  };
  return { sleep, waits };
}

test("429 then 200 serves one response and surfaces no error", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    { status: 429, body: { error: { code: 429, message: "Rate limit exceeded" } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1, cost: 0.5 } } },
  ]);
  const res = await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, { retryBudgetMs: 10_000, sleep: async (ms) => {
      assert.equal(calls.length, 1, "backoff happens before the second request");
      await sleep(ms);
    } }),
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [500], "the first retry uses the base at zero jitter");
  assert.equal(res.answers.team?.type, "choice");
  assert.equal(res.usage.cost, 0.5);
});

test("the first retry preserves the clamped +/-1s jitter range", async (t) => {
  for (const [random, expected] of [[0, 0], [0.5, 500], [0.9995, 1499]]) {
    const { sleep, waits } = retryClock(t, random);
    const { fetch, calls } = fakeFetch([
      { status: 429, body: {} },
      { status: 400, body: {} },
    ]);
    await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep })), /HTTP 400/);
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, expected === 0 ? [] : [expected]);
    t.mock.restoreAll();
    t.mock.timers.reset();
  }
});

test("backoff doubles from the first retry and caps its base at 4s", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    ...Array.from({ length: 5 }, () => ({ status: 503, body: {} })),
    { status: 400, body: {} },
  ]);
  await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 20_000, sleep })), /HTTP 400/);
  assert.equal(calls.length, 6);
  assert.deepEqual(waits, [500, 1_000, 2_000, 4_000, 4_000]);
});

test("a backoff that cannot fit the remaining budget sends no retry", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([{ status: 429, body: {} }]);
  await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 500, sleep })), /HTTP 429/);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test("only a classified in-flight 402 retries, respecting Retry-After", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    { status: 402, body: IN_FLIGHT_402, retryAfter: "2" },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } } } },
  ]);
  const res = await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep }));
  assert.equal(calls.length, 2);
  assert.equal(res.answers.team?.type, "choice");
  assert.deepEqual(waits, [2_000]);
});

test("a 402 Retry-After beyond the budget ends immediately", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([{ status: 402, body: IN_FLIGHT_402, retryAfter: "20" }]);
  await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 20_000, sleep })), (err: unknown) => err instanceof DecisionCallError && err.status === 402);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test("permanent, unknown and malformed 402s never retry", async (t) => {
  const cases = [
    { body: { error: { code: 402, message: "insufficient credits", metadata: { limit_source: "openrouter_credits" } } }, retryAfter: "1" },
    { body: { error: { metadata: { limit_source: "openrouter_key_limit" } } }, retryAfter: "1" },
    { body: { error: { message: "in_flight_budget_exhausted", limit_source: "openrouter_credits" } }, retryAfter: "1" },
    { body: { error: { code: 402 } }, retryAfter: "1" },
    { body: { error: { metadata: { reason: "in_flight_budget_exhausted" } } }, retryAfter: "1" },
    { body: null, retryAfter: "1" },
    { rawBody: "<html>payment required</html>", retryAfter: "1" },
    { body: IN_FLIGHT_402 },
    ...["", "invalid", "0", "-1", "Infinity"].map((retryAfter) => ({ body: IN_FLIGHT_402, retryAfter })),
  ];
  for (const response of cases) {
    resetDecisionBreaker();
    const { fetch, calls } = fakeFetch([{ status: 402, ...response }]);
    const { sleep, waits } = retryClock(t);
    await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 20_000, sleep })), (err: unknown) => err instanceof DecisionCallError && err.status === 402);
    assert.equal(calls.length, 1, JSON.stringify(response));
    assert.deepEqual(waits, []);
    t.mock.restoreAll();
    t.mock.timers.reset();
  }
});

test("a non-JSON 200 body is terminal, with exactly one attempt", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([{ status: 200, rawBody: "<html>not JSON</html>" }]);
  await assert.rejects(callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 20_000, sleep })), /decisions: malformed response:/);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test("body-read socket resets and timeouts retry within the same budget", async (t) => {
  const { sleep, waits } = retryClock(t);
  for (const error of [new TypeError("terminated"), new DOMException("aborted", "AbortError"), new DOMException("timed out", "TimeoutError")]) {
    let calls = 0;
    const fetch: NonNullable<CallDecisionsDeps["fetch"]> = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => {
          if (calls === 1) throw error;
          return { answers: { team: { type: "choice", choice: "a" } } };
        },
      };
    };
    const response = await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep }));
    assert.equal(response.answers.team?.type, "choice");
    assert.equal(calls, 2, error.name);
  }
  assert.deepEqual(waits, [500, 500, 500]);
});

test("unexpected answer-validation errors stay terminal, not transport failures", async (t) => {
  const { sleep, waits } = retryClock(t);
  let calls = 0;
  const fetch: NonNullable<CallDecisionsDeps["fetch"]> = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      text: async () => "",
      // Fault injection: the error occurs inside answer validation,
      // after json() has resolved, not while reading the response.
      json: async () => ({ get answers() { throw new TypeError("validator failed"); } }),
    };
  };
  await assert.rejects(
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep })),
    (err: unknown) => err instanceof DecisionCallError && err.message === "decisions: malformed response: validator failed",
  );
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
});

for (const error of [new TypeError("terminated"), new DOMException("aborted", "AbortError"), new DOMException("timed out", "TimeoutError")]) {
  test(`failed Response ${error.name} body streams exhaust the budget once per call without run-wide failures`, async (t) => {
    const { sleep, waits } = retryClock(t);
    let calls = 0;
    const fetch: NonNullable<CallDecisionsDeps["fetch"]> = async () => {
      calls += 1;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"answers":'));
        },
        pull(controller) {
          controller.error(error);
        },
      }), { status: 200 });
    };
    // Each call gets two failed body reads: the 500ms backoff fits,
    // then the 1000ms backoff does not fit its 1200ms budget.
    const call = (decisionName: DecisionName) => callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { decisionName, retryBudgetMs: 1_200, sleep }),
    );
    const transportError = (err: unknown) => err instanceof DecisionCallError &&
      err.status === undefined && err.breaker === undefined && err.message === `decisions: request failed: ${error.message}`;
    await assert.rejects(call("pr_type"), transportError);
    await assert.rejects(call("pr_type"), transportError);
    await assert.rejects(call("pr_type"), transportError);
    assert.equal(calls, 6, "two attempts count as one failure, not two");
    await assert.rejects(call("pr_type"), (err: unknown) => err instanceof DecisionCallError &&
      err.breaker?.kind === "decision" && err.breaker.name === "pr_type");
    assert.equal(calls, 6, "the decision breaker blocks the fourth call");
    // An HTTP status must not leak from the 200 headers onto a transport
    // failure, and three exhausted calls must not open run-wide.
    await assert.rejects(call("verdict"), transportError);
    assert.equal(calls, 8, "a different decision still sends its requests");
    assert.deepEqual(waits, [500, 500, 500, 500]);
  });
}

test("real timeout signals abort body reads and clamp retries to the remaining budget", { timeout: 5_000 }, async (t) => {
  const { sleep, waits } = retryClock(t);
  const timeouts: number[] = [];
  const timeoutNames: string[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return realTimeout(ms);
  });
  // Native timeout signals use unref timers. Keep the test process alive
  // until they fire; this interval does not drive the signal or fake clock.
  const keepAlive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(keepAlive));
  let calls = 0;
  let lastTimeoutMessage = "";
  const fetch: NonNullable<CallDecisionsDeps["fetch"]> = async (_url, init) => {
    calls += 1;
    const signal = init?.signal;
    assert.ok(signal instanceof AbortSignal, "the client must pass its request signal");
    const duration = timeouts.at(-1)!;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"answers":'));
        const abort = () => {
          // Advance deterministic budget time only AFTER the real signal
          // fires. No assertions depend on wall-clock scheduling latency.
          t.mock.timers.tick(duration);
          const reason: unknown = signal.reason;
          timeoutNames.push(reason instanceof Error ? reason.name : String(reason));
          lastTimeoutMessage = reason instanceof Error ? reason.message : String(reason);
          controller.error(reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      },
    }), { status: 200 });
  };
  // 10ms body timeout + 500ms backoff leaves only 5ms of a 515ms
  // budget: the next request must get a 5ms signal, not another 10ms.
  const call = (decisionName: DecisionName) => callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, { decisionName, retryBudgetMs: 515, timeoutMs: 10, sleep }),
  );
  const transportError = (err: unknown) => err instanceof DecisionCallError &&
    err.status === undefined && err.breaker === undefined &&
    err.message === `decisions: request failed: ${lastTimeoutMessage}`;
  await assert.rejects(call("pr_type"), transportError);
  await assert.rejects(call("pr_type"), transportError);
  await assert.rejects(call("pr_type"), transportError);
  assert.equal(calls, 6, "each two-attempt call counts one decision failure");
  await assert.rejects(call("pr_type"), (err: unknown) => err instanceof DecisionCallError &&
    err.breaker?.kind === "decision" && err.breaker.name === "pr_type");
  assert.equal(calls, 6, "the decision breaker blocks the fourth call");
  await assert.rejects(call("verdict"), transportError);
  assert.equal(calls, 8, "timeouts do not increment the run-wide auth counter");
  assert.deepEqual(waits, [500, 500, 500, 500]);
  assert.deepEqual(timeouts, [10, 5, 10, 5, 10, 5, 10, 5]);
  assert.deepEqual(timeoutNames, Array(8).fill("TimeoutError"));
});

test("a transport failure still retries with backoff", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    { throws: "socket reset" },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } } } },
  ]);
  await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep }));
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [500]);
});

test("a 401 is not retried: a caller error cannot be fixed by trying again", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 401, body: { error: { code: 401, message: "Missing Authentication header" } } },
  ]);
  await assert.rejects(
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000 })),
    /Missing Authentication header/,
  );
  assert.equal(calls.length, 1);
});

test("invalid answers are terminal even when the budget allows retries", async (t) => {
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: {}, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await assert.rejects(
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 10_000, sleep })),
    (err: unknown) => err instanceof DecisionCallError && err.message === 'decisions: response is missing answer "team"',
  );
  assert.equal(calls.length, 1, "the provider answered; a retry would answer identically");
  assert.deepEqual(waits, []);
});

test("retries are bounded by one wall-clock budget, not per attempt", async () => {
  const { fetch, calls } = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  await assert.rejects(
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0 })),
    DecisionCallError,
  );
  assert.equal(calls.length, 1, "a zero budget permits exactly one attempt");
});

test("the retry budget is a ceiling — the call ends with it, not one timeout later", async () => {
  // The budget is the wall-clock allowance for the WHOLE retry loop.
  // The loop used to decide on the elapsed measured BEFORE the
  // attempt and fell back to the full timeout when the remaining
  // budget hit zero, so a request that consumed the budget could
  // still buy one more attempt with the full timeout: the call ran
  // a whole request past its budget (BOOP-455 — the STE polisher's
  // budget gate counts this budget per attempt).
  const { fetch, calls } = hangingFetch();
  const startedAt = Date.now();
  await assert.rejects(
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { retryBudgetMs: 10, timeoutMs: 500 }),
    ),
    DecisionCallError,
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(
    elapsed < 200,
    `the call must end with its 10ms budget, took ${elapsed}ms (a request ran past it)`,
  );
  assert.ok(calls.length >= 1, "the first attempt always runs");
});

// --- breaker -------------------------------------------------------------

// These three pin the fallback breaker: a `callDecisions` call that
// names no decision shares one key, which is the single global
// breaker the per-decision keys replaced (BOOP-483). The pipeline
// call sites all name their decision, so the named tests below are
// the production path.

test("three consecutive 500s open the breaker; the fourth call issues no request", async () => {
  const { fetch, calls } = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const call = () => callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0 }));

  await assert.rejects(call(), DecisionCallError);
  await assert.rejects(call(), DecisionCallError);
  await assert.rejects(call(), DecisionCallError);
  assert.equal(calls.length, 3);

  // Fourth call: the breaker is open, so nothing is sent. The error
  // carries the fallback breaker in a field, not only the message.
  await assert.rejects(
    call(),
    (err: unknown) =>
      err instanceof DecisionCallError &&
      err.breaker?.kind === "fallback" &&
      /breaker open \(unnamed\)/.test(err.message),
  );
  assert.equal(calls.length, 3, "an open breaker must issue no request");
});

test("a success resets the breaker", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 500, body: { error: { code: 500 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = () => callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0 }));
  await assert.rejects(call());
  await call();
  await assert.rejects(call());
  await assert.rejects(call());
  // Failure count is 2 after the reset, so the next call still goes out.
  await call();
  assert.equal(calls.length, 5);
});

test("a call that names no decision logs that it shares the fallback breaker", async () => {
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const log: Array<[string, string]> = [];
  await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, { log: (stage, msg) => log.push([stage, msg]) }),
  );
  assert.deepEqual(log, [["decisions", "decisionName unset; sharing the fallback breaker"]]);

  // A call that names its decision — every pipeline call site —
  // stays silent.
  const named = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const namedLog: Array<[string, string]> = [];
  await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(named.fetch, { decisionName: "pr_type", log: (stage, msg) => namedLog.push([stage, msg]) }),
  );
  assert.equal(namedLog.length, 0);
});

test("no decision shares the fallback breaker key", async () => {
  // The fallback key lives in the same Map as the decision keys. Open
  // the fallback breaker with three unnamed failures, then prove every
  // named decision still issues its request: a decision whose name
  // collided with the fallback key would be short-circuited here. A
  // future decision named like the fallback would fail this test.
  const unnamed = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const callUnnamed = () =>
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(unnamed.fetch, { retryBudgetMs: 0 }));
  await assert.rejects(callUnnamed(), DecisionCallError);
  await assert.rejects(callUnnamed(), DecisionCallError);
  await assert.rejects(callUnnamed(), DecisionCallError);
  await assert.rejects(callUnnamed(), /breaker open \(unnamed\)/);
  assert.equal(unnamed.calls.length, 3, "the fallback breaker is open");

  const names = Object.keys(DECISION_POLICY) as DecisionName[];
  assert.ok(names.length > 0, "the policy table must not be empty");
  for (const name of names) {
    const healthy = fakeFetch([
      { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);
    await callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(healthy.fetch, { retryBudgetMs: 0, decisionName: name }),
    );
    assert.equal(healthy.calls.length, 1, name);
  }
});

// --- per-decision breakers (BOOP-483) --------------------------------------

test("three consecutive failures on one decision open only that decision's breaker", async () => {
  const { fetch, calls } = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const prType = () =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { retryBudgetMs: 0, decisionName: "pr_type" }),
    );

  await assert.rejects(prType(), DecisionCallError);
  await assert.rejects(prType(), DecisionCallError);
  await assert.rejects(prType(), DecisionCallError);
  assert.equal(calls.length, 3);

  // Fourth pr_type call: its breaker is open, so nothing is sent.
  await assert.rejects(
    prType(),
    (err: unknown) =>
      err instanceof DecisionCallError &&
      err.breaker?.kind === "decision" &&
      err.breaker.name === "pr_type" &&
      /breaker open \(pr_type\)/.test(err.message),
  );
  assert.equal(calls.length, 3, "an open breaker must issue no request");

  // Another decision keeps issuing requests: the breaker is
  // pr_type's, not the run's.
  const healthy = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const res = await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(healthy.fetch, { retryBudgetMs: 0, decisionName: "verdict" }),
  );
  assert.equal(healthy.calls.length, 1, "a decision with its own breaker closed must still be served");
  assert.equal(res.answers.team?.type, "choice");
});

test("a success on one decision leaves another decision's counter alone", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    { status: 500, body: { error: { code: 500 } } },
  ]);
  const call = (name: DecisionName) =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { retryBudgetMs: 0, decisionName: name }),
    );

  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("pr_type"), DecisionCallError);
  // A success on verdict resets verdict only. A reset that cleared
  // every entry in the map would zero pr_type's two failures here.
  await call("verdict");
  // pr_type's third failure opens its own breaker: the counter
  // survived a success on a decision it never shared state with.
  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("pr_type"), /breaker open \(pr_type\)/);
  assert.equal(calls.length, 4, "an open breaker must issue no request");
});

test("a named decision's success resets only its own counter", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 500, body: { error: { code: 500 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = (name: DecisionName) =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { retryBudgetMs: 0, decisionName: name }),
    );

  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("verdict"), DecisionCallError);
  await assert.rejects(call("verdict"), DecisionCallError);
  // pr_type's success resets pr_type and only pr_type: verdict stays
  // at two failures, one short of its threshold.
  await call("pr_type");
  // pr_type's counter was reset: the next call goes out instead of
  // short-circuiting.
  await assert.rejects(call("pr_type"), DecisionCallError);
  // verdict, untouched by pr_type's success, trips on its next
  // failure — its third.
  await assert.rejects(call("verdict"), DecisionCallError);
  await assert.rejects(call("verdict"), /breaker open \(verdict\)/);
  assert.equal(calls.length, 7, "an open breaker must issue no request");
  // pr_type still served with verdict's breaker open.
  await call("pr_type");
  assert.equal(calls.length, 8);
});

test("a multi-attempt call counts one failure at its outcome, not one per attempt", async (t) => {
  const { sleep } = retryClock(t);
  const { fetch, calls } = fakeFetch([
    { status: 402, body: IN_FLIGHT_402, retryAfter: "1" },
    { status: 400, body: { error: { code: 400 } } },
  ]);
  const call = () =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { retryBudgetMs: 30_000, decisionName: "pr_type", sleep }),
    );

  // 402 is retried inside the budget; 400 is terminal. Two attempts,
  // one recorded failure.
  await assert.rejects(call(), /HTTP 400/);
  assert.equal(calls.length, 2, "the 402 was retried within the budget");

  // One failure stands where per-attempt accounting would already
  // have two: the next two single-attempt failures open pr_type's
  // breaker, and the call after that short-circuits.
  const singles = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const single = () =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(singles.fetch, { retryBudgetMs: 0, decisionName: "pr_type" }),
    );
  await assert.rejects(single(), DecisionCallError);
  await assert.rejects(single(), DecisionCallError);
  await assert.rejects(single(), /breaker open \(pr_type\)/);
  assert.equal(singles.calls.length, 2, "the multi-attempt call counted once");
});

// --- the run-wide breaker (auth-class failures only) ----------------------

test("401/402/403 failures on different decisions open the run-wide breaker", async () => {
  for (const status of [401, 402, 403]) {
    // A fresh breaker per status: each status must open the run-wide
    // breaker on its own three failures, not piggyback on another's.
    resetDecisionBreaker();
    const { fetch, calls } = fakeFetch([
      { status, body: { error: { code: status, message: `HTTP ${status}` } } },
    ]);
    const call = (name: DecisionName) =>
      callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0, decisionName: name }));

    await assert.rejects(call("pr_type"), DecisionCallError);
    await assert.rejects(call("verdict"), DecisionCallError);
    await assert.rejects(call("adversary"), DecisionCallError);
    assert.equal(calls.length, 3);

    // A decision that never failed short-circuits too: the account
    // is dead, not one question. The message names the run-wide
    // breaker, not the calling decision, and the error carries that
    // in a field.
    await assert.rejects(
      call("evidence"),
      (err: unknown) =>
        err instanceof DecisionCallError &&
        err.breaker?.kind === "run-wide" &&
        /breaker open \(run-wide\)/.test(err.message),
    );
    assert.equal(calls.length, 3, "the run-wide breaker must issue no request");
  }
});

test("a 402 burst that outlives its retry budget feeds the run-wide breaker", async (t) => {
  // One retry fits, then Retry-After no longer fits the remaining
  // budget. Each call counts once on both breakers, not per attempt.
  const { sleep, waits } = retryClock(t);
  const { fetch, calls } = fakeFetch([{ status: 402, body: IN_FLIGHT_402, retryAfter: "1" }]);
  const call = (name: DecisionName) =>
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 1_500, decisionName: name, sleep }));

  await assert.rejects(call("pr_type"), (err: unknown) => err instanceof DecisionCallError && err.status === 402);
  await assert.rejects(call("verdict"), (err: unknown) => err instanceof DecisionCallError && err.status === 402);
  await assert.rejects(call("adversary"), (err: unknown) => err instanceof DecisionCallError && err.status === 402);
  assert.equal(calls.length, 6, "each call retried once within its budget");
  assert.deepEqual(waits, [1_000, 1_000, 1_000]);

  // Three auth-class failures with no success between them: the
  // run-wide breaker is open, and a decision that never failed
  // short-circuits without a request.
  await assert.rejects(
    call("evidence"),
    (err: unknown) =>
      err instanceof DecisionCallError &&
      err.breaker?.kind === "run-wide" &&
      /breaker open \(run-wide\)/.test(err.message),
  );
  assert.equal(calls.length, 6, "the run-wide breaker must issue no request");
});

test("a 402 that ends in a 5xx advances the decision's counter, never run-wide", async (t) => {
  // Final policy (BOOP-485): a transient hold followed by a 5xx
  // counts only toward the decision, not as a dead account.
  const { sleep } = retryClock(t);
  const mixedCalls: number[] = [];
  let attempt = 0;
  const mixed = (async () => {
    mixedCalls.push(1);
    attempt += 1;
    if (attempt % 2 === 1) {
      return { ok: false, status: 402, text: async () => JSON.stringify(IN_FLIGHT_402), headers: new Headers({ "Retry-After": "1" }) };
    }
    t.mock.timers.tick(500);
    return { ok: false, status: 503, text: async () => "" };
  }) as NonNullable<CallDecisionsDeps["fetch"]>;
  const call = (name: DecisionName) =>
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(mixed, { retryBudgetMs: 1_500, decisionName: name, sleep }));

  await assert.rejects(call("pr_type"), /HTTP 503/);
  await assert.rejects(call("verdict"), /HTTP 503/);
  await assert.rejects(call("adversary"), /HTTP 503/);
  assert.equal(mixedCalls.length, 6, "each call retried its 402 once");

  // Three 402s across three decisions would have opened the
  // run-wide breaker had they fed it; they did not, so a decision
  // that never failed goes out.
  const fresh = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fresh.fetch, { retryBudgetMs: 0, decisionName: "evidence" }),
  );
  assert.equal(fresh.calls.length, 1, "the run-wide counter saw no auth failure");

  // The terminal 5xx did advance pr_type's own counter: two more
  // single-attempt failures reach the threshold and open it.
  const singles = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const single = () =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(singles.fetch, { retryBudgetMs: 0, decisionName: "pr_type" }),
    );
  await assert.rejects(single(), DecisionCallError);
  await assert.rejects(single(), DecisionCallError);
  await assert.rejects(single(), /breaker open \(pr_type\)/);
  assert.equal(singles.calls.length, 2, "the mixed call counted one failure");
});

test("a 5xx never opens the run-wide breaker — only the failing decision's own", async () => {
  const { fetch, calls } = fakeFetch([{ status: 500, body: { error: { code: 500 } } }]);
  const call = (name: DecisionName) =>
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0, decisionName: name }));

  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("verdict"), DecisionCallError);
  await assert.rejects(call("adversary"), DecisionCallError);
  assert.equal(calls.length, 3);

  // Every decision is at one failure; none has tripped, and the
  // run-wide breaker has not moved. The fake keeps answering 500,
  // so the rejection names the HTTP status, not the breaker.
  await assert.rejects(call("evidence"), /HTTP 500/);
  assert.equal(calls.length, 4, "a 5xx burst must not take the whole run's decisions down");
});

test("a transient 402 recovered to 200 resets decision and run-wide counters", async (t) => {
  const { sleep, waits } = retryClock(t);
  const failures = fakeFetch([{ status: 401, body: {} }]);
  const fail = (decisionName: DecisionName) => callDecisions({ state: "s", questions: CHOICE_Q }, deps(failures.fetch, { decisionName }));
  await assert.rejects(fail("pr_type"), DecisionCallError);
  await assert.rejects(fail("verdict"), DecisionCallError);
  const recovered = fakeFetch([
    { status: 402, body: IN_FLIGHT_402, retryAfter: "1" },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } } } },
  ]);
  await callDecisions({ state: "s", questions: CHOICE_Q }, deps(recovered.fetch, { decisionName: "pr_type", retryBudgetMs: 10_000, sleep }));
  assert.equal(recovered.calls.length, 2);
  assert.deepEqual(waits, [1_000]);
  // Two more auth failures go out. If success left either counter
  // stale, one of these or the final healthy call would short-circuit.
  await assert.rejects(fail("pr_type"), (err: unknown) => err instanceof DecisionCallError && err.status === 401);
  await assert.rejects(fail("pr_type"), (err: unknown) => err instanceof DecisionCallError && err.status === 401);
  assert.equal(failures.calls.length, 4);
  const healthy = fakeFetch([{ status: 200, body: { answers: { team: { type: "choice", choice: "a" } } } }]);
  await callDecisions({ state: "s", questions: CHOICE_Q }, deps(healthy.fetch, { decisionName: "pr_type" }));
  assert.equal(healthy.calls.length, 1, "both counters were reset by the recovered call");
});

test("a success resets the run-wide auth counter, whichever decision served it", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 401, body: { error: { code: 401 } } },
    { status: 401, body: { error: { code: 401 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
    { status: 401, body: { error: { code: 401 } } },
    { status: 401, body: { error: { code: 401 } } },
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = (name: DecisionName) =>
    callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch, { retryBudgetMs: 0, decisionName: name }));

  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("verdict"), DecisionCallError);
  await call("adversary");
  await assert.rejects(call("pr_type"), DecisionCallError);
  await assert.rejects(call("verdict"), DecisionCallError);
  // Two consecutive auth failures since the reset are not three:
  // the next call still goes out.
  await call("evidence");
  assert.equal(calls.length, 6);
});

test("a breaker opening between attempts does not abort a call; a late success clears run-wide", async (t) => {
  const { sleep } = retryClock(t);
  // Call A enters while every breaker is closed. Its first attempt
  // trips three auth failures on another decision, opening the
  // run-wide breaker between A's attempts. A call in flight is not
  // short-circuited mid-loop — the entry check is the only one — and
  // its second attempt succeeds, which clears the run-wide breaker
  // again (the reopen the recordSuccess comment describes).
  const inner = fakeFetch([{ status: 401, body: { error: { code: 401 } } }]);
  const authFailure = () =>
    callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(inner.fetch, { retryBudgetMs: 0, decisionName: "evidence" }),
    );
  const outerCalls: Captured[] = [];
  let attempt = 0;
  const inFlight = (async (url: string, opts: Record<string, unknown>) => {
    outerCalls.push({ url, opts });
    attempt += 1;
    if (attempt === 1) {
      // Swallow the rejections: the failures' job is to move the
      // counters, not to fail this call's attempt.
      await authFailure().catch(() => {});
      await authFailure().catch(() => {});
      await authFailure().catch(() => {});
      return { ok: false, status: 503, text: async () => "" };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } }),
    };
  }) as NonNullable<CallDecisionsDeps["fetch"]>;

  const res = await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(inFlight, { retryBudgetMs: 60_000, decisionName: "pr_type", sleep }),
  );
  assert.equal(outerCalls.length, 2, "a call in flight finished its attempts");
  assert.equal(res.answers.team?.type, "choice");

  // The late success cleared the run-wide breaker: a decision that
  // never failed goes out instead of short-circuiting.
  const fresh = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fresh.fetch, { retryBudgetMs: 0, decisionName: "verdict" }),
  );
  assert.equal(fresh.calls.length, 1, "the run-wide breaker was cleared by the in-flight success");
});

// --- model routing (BOOP-483) --------------------------------------------

test("a policy model applies when neither the call nor the config names one", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    const call = await resolveDecider({}, {}, fetch);
    await call(
      { state: "s", questions: CHOICE_Q },
      { env: { OPENROUTER_API_KEY: "sk-test" }, decisionName: "pr_type" },
    );
    assert.equal(
      JSON.parse(calls[0]!.opts.body as string).model,
      "cheap/decision-model",
    );
  } finally {
    restore();
  }
});

test("the routed pin (ctx.decisionModel) beats the policy model", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    const call = await resolveDecider({}, { model: "routed/model" }, fetch);
    await call(
      { state: "s", questions: CHOICE_Q },
      { env: { OPENROUTER_API_KEY: "sk-test" }, decisionName: "pr_type" },
    );
    assert.equal(
      JSON.parse(calls[0]!.opts.body as string).model,
      "routed/model",
    );
  } finally {
    restore();
  }
});

test("a per-call model beats the routed pin and the policy model", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    const call = await resolveDecider({}, { model: "routed/model" }, fetch);
    await call(
      { state: "s", questions: CHOICE_Q },
      {
        env: { OPENROUTER_API_KEY: "sk-test" },
        decisionName: "pr_type",
        model: "per-call/model",
      },
    );
    assert.equal(
      JSON.parse(calls[0]!.opts.body as string).model,
      "per-call/model",
    );
  } finally {
    restore();
  }
});

test("a decision with no policy model falls through to the built-in default", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, {}, fetch);
  await call(
    { state: "s", questions: CHOICE_Q },
    { env: { OPENROUTER_API_KEY: "sk-test" }, decisionName: "verdict" },
  );
  assert.equal(JSON.parse(calls[0]!.opts.body as string).model, DEFAULT_DECISION_MODEL);
});

test("a direct callDecisions caller gets the decision's policy model too", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    await callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { decisionName: "pr_type" }),
    );
    assert.equal(JSON.parse(calls[0]!.opts.body as string).model, "cheap/decision-model");
  } finally {
    restore();
  }
});

test("an empty call model falls through to the policy row", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    // "" is not a model id: the `||` chain must treat it as unset. A
    // `??` here would send `model: ""` to the provider instead.
    await callDecisions(
      { state: "s", questions: CHOICE_Q },
      deps(fetch, { decisionName: "pr_type", model: "" }),
    );
    assert.equal(JSON.parse(calls[0]!.opts.body as string).model, "cheap/decision-model");
  } finally {
    restore();
  }
});

test("an empty per-call model keeps the routed pin ahead of a set policy row", async () => {
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const restore = setPolicyModel("pr_type", "cheap/decision-model");
  try {
    const call = await resolveDecider({}, { model: "routed/model" }, fetch);
    // Both layers normalize "" to unset, and the pin outranks a set
    // policy row: a regression that let the row win would send
    // "cheap/decision-model" here.
    await call(
      { state: "s", questions: CHOICE_Q },
      { env: { OPENROUTER_API_KEY: "sk-test" }, decisionName: "pr_type", model: "" },
    );
    assert.equal(JSON.parse(calls[0]!.opts.body as string).model, "routed/model");
  } finally {
    restore();
  }
});

// --- telemetry -----------------------------------------------------------

test("a served decision posts one decisions:<name> row with the response's cost", async () => {
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "typesafe/jev-1.13-20260917", provider: "TypeSafe", usage: { input_tokens: 476, output_tokens: 70, cost: 0.000019992 } } },
  ]);
  const res = await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch));
  const row = decisionLensRow("pr_type", res);
  assert.equal(row.lens, "decisions:pr_type");
  assert.equal(row.model, "typesafe/jev-1.13-20260917");
  assert.equal(row.provider, "TypeSafe");
  assert.equal(row.costUsd, 0.000019992);
  assert.equal(row.inputTokens, 476);
});

test("a response with no cost records 0 rather than NaN", async () => {
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const row = decisionLensRow("pr_type", await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch)));
  assert.equal(row.costUsd, 0);
});

test("a response that names no model still serves its answers", async () => {
  // The model is observability. A provider that stops naming the
  // dated snapshot must not push every call site onto its
  // unavailable path when the answers parsed fine.
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const res = await callDecisions({ state: "s", questions: CHOICE_Q }, deps(fetch));
  assert.deepEqual(res.answers.team, { type: "choice", choice: "a" });
  assert.equal(res.model, undefined);
});

test("a blank model is treated as absent, not as a served id", () => {
  const parsed = parseDecisionsResponse(
    { answers: { team: { type: "choice", choice: "a" } }, model: "", usage: { input_tokens: 1, output_tokens: 1 } },
    CHOICE_Q,
  );
  assert.equal(parsed.model, undefined);
});

test("a lens row marks the model unconfirmed instead of reporting a blank", async () => {
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const res = await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, { model: "typesafe/jev-1.13" }),
  );
  assert.match(
    decisionLensRow("pr_type", res).model,
    /^typesafe\/jev-1\.13 \(unconfirmed\)$/,
  );
});

test("a response assembled off the client records the bare marker, not a blank", () => {
  // The Deps.decide test seam builds a response with no client
  // behind it, so there is no requested id to fall back to.
  const row = decisionLensRow("pr_type", {
    answers: { team: { type: "choice", choice: "a" } },
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  assert.equal(row.model, "unconfirmed");
});

test("the unconfirmed fallback names the model the request actually sent", async () => {
  // The client stamps the resolved id, so a per-call override is
  // recorded under its own name rather than the run-wide pin.
  const { fetch, calls } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const call = await resolveDecider({}, { model: "run-wide/model" }, fetch);
  const res = await call(
    { state: "s", questions: CHOICE_Q },
    { env: { OPENROUTER_API_KEY: "sk-test" }, model: "per-call/model" },
  );
  assert.equal(JSON.parse(calls[0]!.opts.body as string).model, "per-call/model");
  assert.match(decisionLensRow("pr_type", res).model, /^per-call\/model \(unconfirmed\)$/);
  assert.doesNotMatch(res.requestedModel, /run-wide/);
});

test("a served model is recorded verbatim and never marked", async () => {
  const { fetch } = fakeFetch([
    { status: 200, body: { answers: { team: { type: "choice", choice: "a" } }, model: "typesafe/jev-1.13-20260917", usage: { input_tokens: 1, output_tokens: 1 } } },
  ]);
  const res = await callDecisions(
    { state: "s", questions: CHOICE_Q },
    deps(fetch, { model: "typesafe/jev-1.13" }),
  );
  assert.equal(decisionLensRow("pr_type", res).model, "typesafe/jev-1.13-20260917");
});

// --- policy --------------------------------------------------------------

test("BOOP_DECISIONS_ENABLED=0 is the module brake and beats every per-decision switch", () => {
  assert.equal(isDecisionEnabled("pr_type", { BOOP_DECISIONS_ENABLED: "0" }), false);
  assert.equal(
    isDecisionEnabled("pr_type", { BOOP_DECISIONS_ENABLED: "0", BOOP_DECISION_PR_TYPE: "1" }),
    false,
    "the module brake must win over a per-decision override",
  );
});

test("a per-decision switch overrides the table default", () => {
  assert.equal(isDecisionEnabled("pr_type", {}), DECISION_POLICY.pr_type.enabled);
  assert.equal(isDecisionEnabled("complexity", {}), false);
  assert.equal(isDecisionEnabled("complexity", { BOOP_DECISION_COMPLEXITY: "1" }), true);
  assert.equal(isDecisionEnabled("pr_type", { BOOP_DECISION_PR_TYPE: "0" }), false);
});

test("every decision name has an env key and a policy row", () => {
  for (const name of Object.keys(DECISION_POLICY) as DecisionName[]) {
    assert.match(decisionEnvKey(name), /^BOOP_DECISION_[A-Z_]+$/);
    const policy = DECISION_POLICY[name];
    assert.equal(typeof policy.enabled, "boolean", name);
    assert.ok(policy.minConfidence >= 0 && policy.minConfidence <= 1, name);
    if (policy.model !== undefined) {
      assert.equal(typeof policy.model, "string", name);
      assert.ok(policy.model.trim().length > 0, `${name}: policy model must not be an empty string`);
    }
  }
});

test("the decisions that add behavior are all default-off", () => {
  const newOnes: DecisionName[] = [
    "complexity", "bot_bump", "secret_guardrail", "ste_meaning", "ste_polish_accept",
    "prior_findings_credit", "summary_attribution",
    // BOOP-371: the stage-completion verdict.
    "stage_verdict",
  ];
  for (const name of newOnes) {
    assert.equal(DECISION_POLICY[name].enabled, false, `${name} must ship dark`);
  }
});

test("the global min-confidence override wins, and a malformed value falls back", () => {
  assert.equal(minConfidenceFor("pr_type", { BOOP_DECISION_MIN_CONFIDENCE: "0.9" }), 0.9);
  assert.equal(minConfidenceFor("pr_type", { BOOP_DECISION_MIN_CONFIDENCE: "banana" }), DECISION_POLICY.pr_type.minConfidence);
  assert.equal(minConfidenceFor("pr_type", { BOOP_DECISION_MIN_CONFIDENCE: "5" }), DECISION_POLICY.pr_type.minConfidence);
});

test("a noul is gated on the noul value itself — there is no confidence field", () => {
  assert.equal(answerProbability({ type: "noul", noul: 0.8 }), 0.8);
  assert.equal(clearsThreshold({ type: "noul", noul: 0.8 }, "evidence", {}), true);
  assert.equal(clearsThreshold({ type: "noul", noul: 0.2 }, "evidence", {}), false);
});

test("a choice is gated on confidence, falling back to the selected option's probability", () => {
  assert.equal(answerProbability({ type: "choice", choice: "a", confidence: 0.75, probabilities: { a: 0.9 } }), 0.75);
  assert.equal(answerProbability({ type: "choice", choice: "a", probabilities: { a: 0.4 } }), 0.4);
});

test("an answer with no readable probability does not clear the threshold", () => {
  assert.equal(answerProbability(null), null);
  assert.equal(clearsThreshold({ type: "choice", choice: "a" }, "pr_type", {}), false);
  assert.equal(clearsThreshold(null, "pr_type", {}), false);
});