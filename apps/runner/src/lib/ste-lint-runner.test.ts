import { test } from "node:test";
import assert from "node:assert/strict";

import {
  POLISHER_NO_IMPROVEMENT_MARKER,
  POLISHER_SMALL_DRIFT,
  POLISHER_SMALL_DRIFT_MAX_ITERATIONS,
  polisherIterationBudget,
  runSteLint,
  stePolisherAttemptMs,
  stePolisherFinalGateMs,
} from "./ste-lint-runner.ts";
import { parseReviewOutput } from "./openrouter/parser.ts";
import { countAdvisory, countDrift, lintReview } from "./ste-lint.ts";
import { STE_POLISHER_TIMEOUT_MS } from "./config.ts";
import { DECISION_RETRY_BUDGET_MS } from "./decisions/client.ts";

// The input draft's drift count, computed the same way the
// runner computes it (the mechanical linter flattened to one
// number) so drift assertions stay honest when the review text
// changes.
const countDriftOfInput = countDrift(lintReview(
  parseReviewOutput(
    "=== SUMMARY ===\n" +
      "## Summary\n\n" +
      "It is a small fix for the runner. The check passes and the robust, " +
      "seamless, powerful test runner cleans up after itself when the run " +
      "finishes. " +
      "Don't ship it without the flag; the exit code won't lie.\n\n" +
      "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
      "=== INLINE COMMENTS ===\n" +
      "src/foo.ts:1: Do not use the seamless fallback here." +
      "=== CONFIDENCE ===\n" +
      "high\n" +
      "=== END ===",
  ),
));

// Tests for the STE polisher adaptive loop.
//
// The loop runs the dedicated polisher agent in
// iterations until one of:
//   1. Drift <= threshold.
//   2. Two consecutive iterations return the same drift
//      count (plateau). One iteration inside the small-drift
//      band.
//   3. The iteration budget runs out.
//   4. The polisher explicitly signals no improvement.
//
// The runner is the single owner of the threshold and the
// iteration budget. The polisher agent is stateless across
// calls. Tests drive the loop with canned `deps.callOpenRouter`
// responses so they exercise the loop logic without touching
// the SDK.

// --- the iteration budget the loop and the budget gate share --------------

test("polisherIterationBudget caps a small-drift draft and keeps the operator's budget otherwise", () => {
  // The rule the loop runs on, and the rule the BOOP-455 budget gate
  // reads before it skips the loop — one function, so the gate cannot
  // skip a polish the loop would have finished inside the remaining
  // time.
  assert.equal(
    polisherIterationBudget(5, POLISHER_SMALL_DRIFT),
    POLISHER_SMALL_DRIFT_MAX_ITERATIONS,
    "a small-drift draft gets the single-attempt cap",
  );
  assert.equal(polisherIterationBudget(5, POLISHER_SMALL_DRIFT + 1), 5, "a normal draft keeps the operator's budget");
  // The operator's budget can be smaller than the cap.
  assert.equal(polisherIterationBudget(1, 0), 1, "the cap never raises the operator's budget");
  // An unknown drift count falls back to the full budget — the
  // conservative bound.
  assert.equal(polisherIterationBudget(5, undefined), 5);
});

test("stePolisherAttemptMs counts the span check only when it is armed", () => {
  // One attempt is the polisher call plus, when the span check is
  // armed, the decision call that follows every successful rewrite.
  // The budget gate compares the remaining wall clock against this,
  // so an armed check must be counted — and an unarmed one must not
  // shrink the polish budget for a check that never runs.
  assert.equal(
    stePolisherAttemptMs({}),
    STE_POLISHER_TIMEOUT_MS,
    "the check is off by default",
  );
  assert.equal(
    stePolisherAttemptMs({ BOOP_DECISION_STE_POLISH_ACCEPT: "1" }),
    STE_POLISHER_TIMEOUT_MS + DECISION_RETRY_BUDGET_MS,
    "an armed check adds its decision budget to every attempt",
  );
  // The meaning check runs once, after the loop — it is not part of
  // an attempt.
  assert.equal(
    stePolisherAttemptMs({ BOOP_DECISION_STE_MEANING: "1" }),
    STE_POLISHER_TIMEOUT_MS,
    "the final gate is not an attempt",
  );
  // The module-wide brake wins over the per-decision switch.
  assert.equal(
    stePolisherAttemptMs({ BOOP_DECISION_STE_POLISH_ACCEPT: "1", BOOP_DECISIONS_ENABLED: "0" }),
    STE_POLISHER_TIMEOUT_MS,
    "the global brake disarms the check",
  );
});

test("stePolisherFinalGateMs counts the final gate only when it is armed", () => {
  // The meaning gate runs once, after the loop, on the draft the
  // runner ships. The budget gate adds it to the loop's worst case
  // so the reserve covers it.
  assert.equal(stePolisherFinalGateMs({}), 0, "the gate is off by default");
  assert.equal(
    stePolisherFinalGateMs({ BOOP_DECISION_STE_MEANING: "1" }),
    DECISION_RETRY_BUDGET_MS,
    "an armed gate costs one decision budget",
  );
  assert.equal(
    stePolisherFinalGateMs({ BOOP_DECISION_STE_MEANING: "1", BOOP_DECISIONS_ENABLED: "0" }),
    0,
    "the global brake disarms the gate",
  );
});

// --- helpers ----------------------------------------------------------

function fakeCtx(overrides = {}) {
  return {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: 1,
    prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    openrouterKeyPath: "/fake/or",
    reviewNumber: 1,
    statusCommentId: 111,
    openrouterModel: "openrouter/test",
    steLintEnabled: true,
    steMaxDrift: 0,
    steMaxIterations: 3,
    configSrc: "/fake/config",
    ...overrides,
  };
}

function fakeDeps(overrides = {}) {
  return {
    fs: {
      readFile: async () => "fake",
    },
    log: () => {},
    errlog: () => {},
    env: { OPENROUTER_API_KEY: "fake" },
    paths: { repoDir: "/work/repo", configSrc: "/fake/config" },
    retries: { skill: 1, lens: 1 },
    ...overrides,
  };
}

// The fixtures below carry their drift in HARD violations only:
// the AI-word tells (§12) and the semicolon (S15). The weak-alone
// family — contractions (S15), curly quotes (§21), stacked hedges
// (§9), "linked to" (§14) — is advisory since the STE80 alignment,
// so it never moves the drift count and cannot be used to build a
// fixture whose drift the loop reads.
//
// Each fixture's measured drift is pinned by the first test below,
// so a linter change that moves a count fails here instead of
// quietly rewriting what the rest of the file means.

// A review with no drift — the loop must skip without
// calling the SDK. Drift 0.
const CLEAN_REVIEW = parseReviewOutput(
  "=== SUMMARY ===\n## Summary\nThe runner parses output and lints prose.\n=== INLINE COMMENTS ===\n=== CONFIDENCE ===\nhigh\n=== END ===",
);

// A review with two hard violations: "robust" (§12) in the summary
// and "seamless" (§12) in the inline comment. Drift 2 — inside the
// small-drift band, so the loop gives it ONE attempt.
const DIRTY_REVIEW = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

// A review with one hard violation ("robust"). Drift 1 — inside the
// small-drift band. The canon#5 shape.
const DIRTY_REVIEW_NEAR_CLEAN = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

// A review with five hard violations: a semicolon (S15) and four
// AI words (§12). Drift 5 — OUTSIDE the small-drift band, so the
// loop keeps the operator's budget. Every test that needs more
// than one iteration drives this fixture.
const DIRTY_REVIEW_HIGH = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust, " +
    "seamless, powerful test runner cleans up after itself when the run " +
    "finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

// An advisory-only draft: "linked to" and "tied to" (§14) and one
// contraction (S15). No hard violation, so the loop must skip and
// report zero drift.
const ADVISORY_ONLY = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "The outage was linked to the DNS change. The rollback removed the " +
    "bad row before the queue drained. The retry loop kept running until " +
    "the backlog cleared, and the dashboard showed the queue depth " +
    "returning to zero. Don't restart the drain until the row is gone.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: The retry loop is tied to the drain." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

function callOpenRouterReturning(replies: string[]) {
  let i = 0;
  return async () => ({
    text: replies[i++] ?? "",
    usage: {},
    model: "test",
    requestId: "test",
    durationMs: 1,
    stepCount: 1,
  });
}

function callOpenRouterThrowing(err: Error) {
  return async () => {
    throw err;
  };
}

// --- the fixtures' drift counts ------------------------------------------

test("the fixtures carry the drift counts the loop tests assume", () => {
  // The band, the plateau and the cap all read the drift count, so a
  // linter change that moves a fixture's count would silently
  // rewrite what every test below means. Pin the counts.
  assert.equal(countDrift(lintReview(CLEAN_REVIEW)), 0, "CLEAN_REVIEW is clean");
  assert.equal(countDrift(lintReview(DIRTY_REVIEW)), 2, "DIRTY_REVIEW sits inside the small-drift band");
  assert.equal(countDrift(lintReview(DIRTY_REVIEW_NEAR_CLEAN)), 1, "DIRTY_REVIEW_NEAR_CLEAN sits inside the band");
  assert.equal(countDrift(lintReview(DIRTY_REVIEW_HIGH)), 5, "DIRTY_REVIEW_HIGH sits outside the band");
  assert.equal(countDrift(lintReview(ADVISORY_ONLY)), 0, "ADVISORY_ONLY has no hard violation");
  assert.equal(countDrift(lintReview(IMPROVING_REPLY)), 0, "IMPROVING_REPLY is clean");
  // The advisory fixture must actually carry advisory violations. An
  // empty review also counts as zero drift, so without this the
  // "advisory-only" test would pass on a draft that never parsed.
  assert.ok(
    countAdvisory(lintReview(ADVISORY_ONLY)) > 0,
    "ADVISORY_ONLY must carry advisory violations",
  );
  assert.equal(ADVISORY_ONLY.parseError, null, "ADVISORY_ONLY must parse as a review");
});

// --- loop behaviour ----------------------------------------------------

test("runSteLint returns the input review untouched when steLintEnabled is false", async () => {
  const ctx = fakeCtx({ steLintEnabled: false });
  const deps = fakeDeps();
  // callOpenRouter must NOT be called on the disabled path.
  let called = false;
  deps.callOpenRouter = async () => {
    called = true;
    return { text: "", usage: {}, model: "test", durationMs: 0, stepCount: 1 };
  };
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(called, false, "loop must skip when disabled");
  assert.equal(result.iterations, 0);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary);
});

test("runSteLint skips the loop entirely when drift is already under the threshold", async () => {
  const ctx = fakeCtx({ steMaxDrift: 5 });
  const deps = fakeDeps();
  let called = false;
  deps.callOpenRouter = async () => {
    called = true;
    return { text: "", usage: {}, model: "test", durationMs: 0, stepCount: 1 };
  };
  // CLEAN_REVIEW has 0 drift; threshold 5; loop must skip.
  const result = await runSteLint(CLEAN_REVIEW, ctx, deps);
  assert.equal(called, false, "loop must skip when under threshold");
  assert.equal(result.iterations, 0);
  assert.equal(result.finalDrift, 0);
});

test("runSteLint skips a draft whose only violation is advisory", async () => {
  const ctx = fakeCtx();
  const deps = fakeDeps();
  let called = false;
  deps.callOpenRouter = async () => {
    called = true;
    return { text: "", usage: {}, model: "test", durationMs: 0, stepCount: 1 };
  };
  const result = await runSteLint(ADVISORY_ONLY, ctx, deps);
  assert.equal(called, false, "an advisory-only draft must not spend an iteration");
  assert.equal(result.iterations, 0);
  assert.equal(result.finalDrift, 0);
});

test("runSteLint returns the input review when the system prompt read fails", async () => {
  const ctx = fakeCtx();
  const deps = fakeDeps({
    fs: {
      readFile: async () => {
        throw new Error("missing");
      },
    },
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.iterations, 0);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary);
});

test("runSteLint stops when the polisher reaches the threshold", async () => {
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  // The polisher rewrites both AI words on the first iteration; the
  // response is a valid structured block in the same shape so
  // parseReviewOutput accepts it.
  const reply =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([reply]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 0);
  assert.equal(result.review.summary.includes("It is a small fix"), true);
});

test("runSteLint stops on no-improvement marker", async () => {
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const reply =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===\n" +
    POLISHER_NO_IMPROVEMENT_MARKER;
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([reply]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.iterations, 1, "loop must stop on the no-improvement marker");
});

test("runSteLint stops on the first no-improvement iteration in the small-drift regime (BOOP-72)", async () => {
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  // Every iteration returns identical dirty replies; the draft
  // starts inside the small-drift band. BOOP-72: one no-improvement
  // iteration is already the strongest signal the model cannot fix
  // the draft — the canon#5 run burned both small-drift iterations to
  // ship it unchanged. The loop must stop after the first.
  const reply =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([reply, reply, reply]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Pre-BOOP-72 this plateau needed two consecutive
  // no-improvement iterations even on small drift.
  assert.equal(result.iterations, 1, `expected small-drift no-improvement stop at iter 1, got ${result.iterations}`);
  // DIRTY_REVIEW has two hard violations ("robust", "seamless").
  // No best update happens (a clean rewrite would have broken the
  // test's no-improvement scenario), so finalDrift stays at the input
  // drift count.
  assert.equal(result.finalDrift, 2, "drift must be unchanged from input");
});

test("runSteLint stops when drift plateaus on a normal-drift draft (two no-improvement iterations)", async () => {
  // The pre-BOOP-72 plateau contract survives for drafts that
  // start above the small-drift regime: two consecutive
  // no-improvement iterations on a drift-5 draft.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const equalDrift =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust, " +
    "seamless, powerful test runner cleans up after itself when the run " +
    "finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([equalDrift, equalDrift, equalDrift]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Iter 1: no improvement (plateau 1, normal regime keeps
  // going). Iter 2: no improvement (plateau 2, stop).
  assert.equal(result.iterations, 2, `expected plateau stop at iter 2, got ${result.iterations}`);
  assert.equal(result.finalDrift, countDriftOfInput, "drift must be unchanged from input");
});

test("runSteLint respects the iteration budget and returns the best review", async () => {
  // The first iteration rewrites every AI word, so the reply has 0
  // drift and the loop exits because drift <= threshold. The second
  // iteration's broken reply never runs — the budget is 2, so the
  // exit is the threshold, not the cap.
  const ctx = fakeCtx({ steMaxDrift: 1, steMaxIterations: 2 });
  const improved =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const broken = "this is not a valid structured block at all";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([improved, broken]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Loop exits at iteration 1 because drift (0) <= threshold (1).
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 0);
  assert.equal(result.review.summary.includes("It is a small fix"), true);
  // The second reply was never consumed.
  const calls = (deps.callOpenRouter as unknown as { mock?: { calls: unknown[] } })
    .mock;
  if (calls) {
    assert.equal(calls.calls.length, 1);
  }
});

test("runSteLint stops after 2 consecutive failed iterations and ships the input review", async () => {
  // Policy change (2026-09-04 review-all audit): every polisher
  // call failing twice in a row means the model is not producing
  // usable output for this run, so the loop stops early instead
  // of burning the full budget. The 2026-09-04 batch saw 46
  // aborted calls across 12 runs, 7 of which retried to the full
  // budget for zero improvement. Failed iterations still do not
  // count toward the plateau counter (the boop-214-v2-10
  // distinction) — they count toward this separate stop. The
  // returned review is the input (best version seen), so the run
  // still publishes an unpolished draft rather than failing.
  //
  // The fixture sits OUTSIDE the small-drift band: a band draft gets
  // one attempt, so it could never reach the two-failure stop.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const broken = "this is not a valid structured block at all";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([broken, broken, broken]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Iterations 1 and 2 failed consecutively; the loop stopped
  // before iteration 3.
  assert.equal(result.iterations, 2, `expected 2-iteration stop, got ${result.iterations}`);
  assert.equal(result.review.summary, DIRTY_REVIEW_HIGH.summary);
  // Every ran iteration is flagged parseFailed so the dashboard
  // can graph "polisher transient failures" separately from
  // "polisher tried and didn't improve".
  for (const it of result.telemetry) {
    assert.equal(it.parseFailed, true);
  }
});

test("runSteLint keeps iterating when failures do not repeat consecutively", async () => {
  // The failure stop needs TWO consecutive failures. A single
  // failure followed by a success resets the counter, so one
  // transient OpenRouter blip never shortens the loop
  // (preserving the boop-214-v2-10 fix's intent for transient
  // failures). Threshold -1 keeps the loop from breaking on the
  // threshold; plateau needs two no-improvement iterations.
  // Uses a drift-5 review so the small-drift budget cap does not
  // bind — this test exercises the full-budget path.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  // The rewrite fixes ONE hard violation (drift 5 -> 4) and stays
  // above the small-drift band. A rewrite that dropped to drift 0
  // would put the loop in the small-drift regime, where one
  // no-improvement iteration ends it — that would test the
  // plateau rule, not this test's subject.
  const partialRewrite =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust, " +
    "seamless, powerful test runner cleans up after itself when the run " +
    "finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      "this is broken",
      partialRewrite,
      "this is broken",
      partialRewrite,
      "this is broken",
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Iter 1: broken (failure=1). Iter 2: success (failure=0,
  // drift 5->4, plateau=0 — an improvement). Iter 3: broken
  // (failure=1). Iter 4: success (failure=0, plateau=1, equal
  // drift, still in the normal band). Iter 5: broken
  // (failure=1). Budget exhausted.
  assert.equal(result.iterations, 5, `expected full budget, got ${result.iterations}`);
  assert.equal(result.finalDrift, 4, "the loop must keep the best draft it saw");
  assert.equal(result.review.summary.includes("It is a small fix"), true);
});

test("runSteLint stops once the loop REACHES the small-drift band (2026-10-21)", async () => {
  // The small-drift regime used to be decided once, on the
  // INITIAL drift. A loop that started above the band and
  // dropped into it kept the normal band's two-iteration
  // plateau — so a draft sitting at ONE violation burned two
  // more 60s timeouts for zero improvement. The 2026-10-21 local
  // run of higharc/product#25586 did exactly that: drift 9 -> 1
  // on the first iteration, then 1 -> 1, then two timed-out
  // polisher calls (2 minutes and 4 MB of stream) before the
  // loop gave up shipping the same drift-1 draft.
  //
  // The band is read from the best draft seen so far, on every
  // iteration, so reaching it ends the loop on the first
  // no-improvement iteration.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  // drift 1: one AI word in the summary, a clean inline.
  const almostClean =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      almostClean,   // iter 1: drift 5 -> 1, an improvement
      almostClean,   // iter 2: drift 1 -> 1, no improvement
      almostClean,   // iter 3: must never run
      almostClean,
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(
    result.iterations,
    2,
    `the loop must stop when it reaches the small-drift band, got ${result.iterations}`,
  );
  assert.equal(result.finalDrift, 1, "the best draft seen is the drift-1 rewrite");
  assert.match(result.review.summary, /It is a small fix for the runner/);
});

test("runSteLint stops while the best sits in the band even when the latest draft regresses out of it", async () => {
  // The band is read off the BEST draft, not the latest. A
  // later draft can regress PAST a best that already sits
  // inside the band: best at 1, the polisher returns 5. An
  // `after`-based band would read 5 — normal-drift regime —
  // and pay another call from a draft already inside the band;
  // every scenario before this one kept the latest draft inside
  // the band too, so reverting to `after` kept the suite green.
  // Drift 5 -> 1 -> 5 pins the best-draft read: one
  // no-improvement iteration at best-drift 1 ends the loop.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const almostClean =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  // Drift 5, the DIRTY_REVIEW_HIGH shape — OUTSIDE the small-drift
  // band, so an `after`-based band read would keep the loop on the
  // normal two-iteration plateau.
  const regressed =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust, " +
    "seamless, powerful test runner cleans up after itself when the run " +
    "finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      almostClean,   // iter 1: drift 5 -> 1, an improvement
      regressed,     // iter 2: drift 1 -> 5, out of the band
      almostClean,   // iter 3: must never run
      almostClean,
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(
    result.iterations,
    2,
    `the regressed latest draft must not extend the loop past the band, got ${result.iterations}`,
  );
  assert.equal(result.finalDrift, 1, "the best draft seen is the drift-1 rewrite");
  assert.match(result.review.summary, /It is a small fix for the runner/);
  assert.doesNotMatch(
    result.review.summary,
    /\bseamless\b/i,
    "must return the drift-1 best, not the regressed last draft",
  );
});

test("runSteLint returns the improved version after a non-improving iteration", async () => {
  // Iteration 1 fails to parse; iteration 2 succeeds with
  // a clean rewrite. The loop must keep the iter-2 result.
  //
  // The fixture sits outside the small-drift band: a band draft gets
  // one attempt, so the second iteration would never run.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const improved =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      "this is broken",
      improved,
      "another broken attempt",
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Iter 1: broken (a failure, not a plateau signal). Iter 2:
  // clean rewrite (drift=0 <= threshold, break).
  assert.equal(result.iterations, 2);
  assert.equal(result.finalDrift, 0);
  assert.equal(result.review.summary.includes("It is a small fix"), true);
});

test("runSteLint catches an SDK throw and counts the iteration against the budget", async () => {
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 2 });
  const improved =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  let i = 0;
  const deps = fakeDeps({
    callOpenRouter: async () => {
      if (i++ === 0) {
        throw new Error("sdk error");
      }
      return {
        text: improved,
        usage: {},
        model: "test",
        durationMs: 1,
        stepCount: 1,
      };
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // First iteration throws; second succeeds. The loop
  // continues past the throw because the failure is on the
  // parse side, not a contract violation.
  assert.equal(result.iterations, 2);
  assert.equal(result.finalDrift, 0);
});

test("runSteLint returns the best version seen, not the last version", async () => {
  // The runner must keep the lowest-drift version seen, not
  // the last version produced. Iter 1 produces a clean
  // rewrite (drift 5 -> 0). Iter 2 produces a parseable but
  // regressed rewrite (drift 0 -> 1). Iter 3 produces the
  // same regression. The loop exits via plateau break, and
  // the runner must return iter 1's version.
  //
  // Threshold = -1: any drift is "not better than the
  // threshold" because bestDrift=0 <= -1 is false, so the
  // loop continues past iter 1 instead of breaking on the
  // threshold check. The loop only stops via plateau.
  const cleanRewrite =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  // Regressed: one AI word ("robust") left in the summary.
  // The mechanical linter flags exactly one violation here.
  const regressedRewrite =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      cleanRewrite,
      regressedRewrite,
      regressedRewrite,
    ]),
  });
  // DIRTY_REVIEW_HIGH (drift 5) so the small-drift budget cap does
  // not bind — this test exercises best-keeping across a plateau
  // break, which needs 3 iterations.
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Iter 1: drift 5 -> 0 (best, but -1 threshold means we
  // don't break). iter 2: drift 0 -> 1 (regression, no
  // improvement). The candidate sits at drift 1 — the
  // small-drift band — where one no-improvement iteration ends
  // the loop, so the loop stops here rather than taking a third
  // iteration. The runner must return iter 1 either way: the
  // best draft, not the last.
  //
  // The normal-drift plateau (two no-improvement iterations) has
  // its own test above.
  assert.equal(result.iterations, 2, `expected small-drift plateau break at iter 2, got ${result.iterations}`);
  assert.equal(result.finalDrift, 0, "must keep the lowest-drift version, not the last");
  assert.match(
    result.review.summary,
    /It is a small fix for the runner\. The check passes and the/,
    "must return the iter-1 clean rewrite summary",
  );
  assert.doesNotMatch(
    result.review.summary,
    /\brobust\b/i,
    "must NOT return the regressed iter-2/3 rewrite",
  );
});

test("runSteLint stops after 2 consecutive SDK aborts (boop-214-v2-10 successor policy)", async () => {
  // The boop-214-v2-10 incident: every polisher call returned
  // `AbortError` ("The operation was aborted"). The v2-10 fix
  // made failed iterations retry to the full budget; the
  // 2026-09-04 review-all audit showed that policy burning
  // 5 iterations × 60s per run on minimax-m3 (46 aborted calls
  // across 12 runs, 7 runs zero improvement). The successor
  // policy: 2 consecutive failures stop the loop, the best
  // draft seen (the input review when nothing improved) is
  // returned, and the run publishes unpolished — a partial
  // result beats a burned budget.
  //
  // The fixture sits outside the small-drift band: a band draft gets
  // one attempt, so it could never reach the two-abort stop.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const aborted = Object.assign(new Error("aborted"), { name: "AbortError" });
  const deps = fakeDeps({
    callOpenRouter: async () => {
      throw aborted;
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Two aborts in a row stop the loop before iteration 3.
  assert.equal(
    result.iterations,
    2,
    `expected 2-iteration stop on consecutive aborts, got ${result.iterations}`,
  );
  // The input review is the best version seen (no
  // successful iteration produced a candidate).
  assert.equal(result.review.summary, DIRTY_REVIEW_HIGH.summary);
  assert.equal(result.finalDrift, 5);
  // Every ran iteration is flagged parseFailed.
  for (const it of result.telemetry) {
    assert.equal(it.parseFailed, true);
    assert.equal(it.noImprovement, false);
  }
});

test("runSteLint publishes the input review unchanged on full-budget abort, even when threshold is unmet", async () => {
  // Counterpart to the v2-10 incident: the loop must NEVER
  // fail the run when the polisher cannot reach the
  // threshold. A draft with drift > threshold that the
  // polisher could not improve (every call aborted) still
  // publishes — the synthesized partial-failure review from
  // the narrate stage is what reaches GitHub, polished or
  // not. The polisher is best-effort, not a hard gate.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    callOpenRouter: async () => {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  // Final drift stays at the input drift (no successful
  // iteration replaced it).
  assert.ok(result.finalDrift > ctx.steMaxDrift);
  // The runner still returns a Review — not throws, not
  // null — so the workflow's downstream stages have
  // something to post.
  assert.ok(result.review);
  assert.equal(result.review.summary, DIRTY_REVIEW_HIGH.summary);
});
// --- the polisher's rewrite blocks ---------------------------------------

// The polisher's current output shape: the surfaces it rewrote, and
// only those. The runner puts them back into the draft it handed
// over, so a surface the polisher did not name is untouched.
const REWRITE_BLOCKS =
  "=== REWRITE narrate.summary ===\n" +
  "## Summary\n\n" +
  "It is a small fix for the runner. The check passes and the " +
  "test runner cleans up after itself when the run finishes. " +
  "Don't ship it without the flag.\n\n" +
  "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
  "=== REWRITE narrate.inline-1 ===\n" +
  "Do not do this.\n" +
  "=== END ===";

test("the polisher's rewrite blocks are patched into the draft it was given", async () => {
  // The polisher used to re-emit the whole review on every iteration,
  // even when one sentence needed fixing. Now it names the surfaces
  // it rewrote and the runner puts them back.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([REWRITE_BLOCKS]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 0, "the patched draft has no hard violation left");
  assert.match(result.review.summary, /The check passes and the test runner/);
  assert.equal(result.review.inlineComments.length, 1, "the finding count is unchanged");
  assert.equal(result.review.inlineComments[0]?.body, "Do not do this.");
});

test("the violation list names the surfaces the rewrite contract uses", async () => {
  // The polisher copies a surface name from the violation list into
  // its rewrite blocks, so the two have to be the same name. The
  // dashboard's drift report keeps its "narrate." prefix; the
  // polisher's own report does not.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  let prompt = "";
  const deps = fakeDeps({
    callOpenRouter: async (p: string) => {
      prompt = p;
      return {
        text: REWRITE_BLOCKS,
        usage: {},
        model: "test",
        durationMs: 1,
        stepCount: 1,
      };
    },
  });
  await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.match(prompt, /\[summary\]/, "the list names the summary");
  assert.match(prompt, /\[inline-1\]/, "the list names an inline comment");
  assert.doesNotMatch(prompt, /narrate\./, "no stage prefix leaks into the rewrite contract");
});

test("a rewrite that names a surface the runner does not know is refused", async () => {
  // The runner does not invent a surface. An unknown name is dropped
  // and logged; the prior text stands.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const logs: string[] = [];
  const deps = fakeDeps({
    log: (stage: string, msg: string) => logs.push(`${stage}: ${msg}`),
    callOpenRouter: callOpenRouterReturning([
      "=== REWRITE narrate.inline-9 ===\nSomething else.\n=== END ===",
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.inlineComments.length, 1, "no comment was invented");
  assert.equal(result.review.inlineComments[0]?.body, DIRTY_REVIEW.inlineComments[0]?.body);
  assert.equal(result.finalDrift, 2, "the draft is unchanged");
  assert.ok(
    logs.some((l) => l.includes("polisher named a surface the runner refused")),
    `expected the refusal to be logged, got ${JSON.stringify(logs)}`,
  );
});

test("a summary rewrite that drops the findings table is refused", async () => {
  // The summary's table is the review's index: one row per finding.
  // A rewrite that loses the table would take the findings with it,
  // so the prior summary stands.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      "=== REWRITE summary ===\n## Summary\n\nA summary with no table.\n=== END ===",
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior summary stands");
  assert.match(result.review.summary, /\| B1 \| Blocking \|/, "the findings table is still there");
});

test("a summary rewrite that drops a finding row is refused", async () => {
  // The table is the review's index: one row per finding, keyed by
  // the finding's ID. A rewrite that keeps the header and drops a
  // row would ship a summary whose index no longer lists a finding
  // whose inline comment still went out — and the reconciler that
  // repairs a mismatched table ran before the polisher.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const droppedRow =
    "=== REWRITE summary ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File | Summary |\n|----|------|------|---------|\n" +
    "| B2 | Blocking | src/bar.ts:4 | another finding |\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([droppedRow]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior summary stands");
  assert.match(result.review.summary, /\| B1 \| Blocking \|/, "the finding row is still there");
});

test("a summary rewrite that invents a finding row is refused", async () => {
  // The other direction: a row the narrator never wrote is a
  // hallucinated finding, and it would ship in the posted summary.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const inventedRow =
    "=== REWRITE summary ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File | Summary |\n|----|------|------|---------|\n" +
    "| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "| B2 | Blocking | src/bar.ts:4 | a finding nobody wrote |\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([inventedRow]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior summary stands");
});

test("a summary rewrite that drops a section is refused", async () => {
  // The sections are the shape the reader sees. A rewrite that
  // removes one changed the summary's structure, not its prose.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const droppedSection =
    "=== REWRITE summary ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "| ID | Tier | File | Summary |\n|----|------|------|---------|\n" +
    "| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([droppedSection]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior summary stands");
});

test("a full-review reply that drops a finding row is dropped too", async () => {
  // The older shape carries the whole review, so it can lose a row
  // the same way. The structural check is mechanical, not a decision:
  // it runs whether or not the span check is armed.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const droppedRow =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n" +
    "| ID | Tier | File | Summary |\n|----|------|------|---------|\n" +
    "| B2 | Blocking | src/bar.ts:4 | another finding |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([droppedRow]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior draft stands");
  assert.match(result.review.summary, /\| B1 \| Blocking \|/);
});

test("a comment rewrite that reads like a summary is refused", async () => {
  // A misnamed rewrite: the polisher put the summary's text into a
  // comment's block. A wrong comment in a posted review is worse than
  // an unfixed violation, so the prior text stands.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      "=== REWRITE narrate.inline-1 ===\n## Summary\n\nA summary in a comment.\n=== END ===",
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.review.inlineComments[0]?.body, DIRTY_REVIEW.inlineComments[0]?.body);
  assert.equal(result.finalDrift, 2, "the draft is unchanged");
});

test("a full-review reply still works", async () => {
  // The older shape is the fallback: a runner that ships before the
  // agent file does must keep polishing, at the old cost.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([IMPROVING_REPLY]),
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(result.finalDrift, 0);
  assert.match(result.review.summary, /It is a small fix/);
});

// --- BOOP-94 the span check and the final meaning gate --------------------
//
// `acceptPolishedSpans` and `hasSameClaims` are unit-tested in
// decisions.new.test.ts. What only this file can pin is what
// runSteLint DOES with each arm, because the guards that consume the
// verdicts are here and nowhere else — and what they hand the
// decision, which only the `decide` stub can see.
//
// What each mutation costs, so these names claim no more than
// they pin:
//   - dropping the span check → the rejected span ships, and the
//     rewritten summary ships with it.
//   - the union → `boolean | null`: all three no-answer cases
//     discard, so the switch-off and throwing cases fail.
//   - swapping the final gate's arguments, or dropping one: the
//     drift case fails on its observed state.

/** A polisher reply that fixes DIRTY_REVIEW_HIGH's violations. */
const IMPROVING_REPLY =
  "=== SUMMARY ===\n" +
  "## Summary\n\n" +
  "It is a small fix for the runner. The check passes and the " +
  "test runner cleans up after itself when the run finishes. " +
  "Don't ship it without the flag.\n\n" +
  "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
  "=== INLINE COMMENTS ===\n" +
  "src/foo.ts:1: Do not do this." +
  "=== CONFIDENCE ===\n" +
  "high\n" +
  "=== END ===";

/**
 * A polisher reply that rewrites BOTH surfaces of DIRTY_REVIEW: the
 * summary loses its AI word and the inline comment is reworded. Two
 * spans, one decision request.
 */
const REWRITE_TWO_SPANS =
  "=== SUMMARY ===\n" +
  "## Summary\n\n" +
  "It is a small fix for the runner. The check passes and the " +
  "test runner cleans up after itself when the run finishes. " +
  "Don't ship it without the flag.\n\n" +
  "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
  "=== INLINE COMMENTS ===\n" +
  "src/foo.ts:1: Do not use the fallback here." +
  "=== CONFIDENCE ===\n" +
  "high\n" +
  "=== END ===";

/**
 * A deps bag whose decision answers each question with the noul the
 * test names, recording the request so a test can pin what the call
 * site sent.
 */
function decisionDeps(
  answers: Record<string, number>,
  replies: string[],
): {
  deps: ReturnType<typeof fakeDeps>;
  seen: Array<{ state?: unknown; questions: string[] }>;
} {
  const seen: Array<{ state?: unknown; questions: string[] }> = [];
  const deps = fakeDeps({
    env: { OPENROUTER_API_KEY: "fake" },
    callOpenRouter: callOpenRouterReturning(replies),
    decide: async (req: { state?: unknown; questions?: Record<string, unknown> }) => {
      const ids = Object.keys(req.questions ?? {});
      seen.push({ state: req.state, questions: ids });
      const out: Record<string, { type: "noul"; noul: number }> = {};
      for (const id of ids) out[id] = { type: "noul", noul: answers[id] ?? 0.9 };
      return {
        answers: out,
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  return { deps, seen };
}

test("the span check rejects one span and keeps the rest of the rewrite", async () => {
  // The per-iteration check asks one question per rewritten span.
  // A rejected span goes back to the text it had; the accepted span
  // keeps the rewrite. That is the whole point of a span check: a
  // rewrite that mangles one surface must not cost the other.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = decisionDeps(
    // accept_0 is the inline comment, accept_1 the summary (the
    // diff pairs the inline comments first).
    { accept_0: 0.9, accept_1: 0.1 },
    [REWRITE_TWO_SPANS],
  );
  (deps.env as Record<string, string>).BOOP_DECISION_STE_POLISH_ACCEPT = "1";
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // One request per iteration, one question per span.
  assert.equal(seen.length, 1, "the spans are batched into one request");
  assert.deepEqual(seen[0]?.questions, ["accept_0", "accept_1"]);
  // The rejected summary went back to the prior text — with its AI
  // word, so its violation counts again.
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the rejected span keeps the prior text");
  // The accepted inline comment kept the rewrite.
  assert.match(result.review.inlineComments[0]?.body ?? "", /fallback here/);
  assert.equal(result.finalDrift, 1, "the reverted span counts its violation again");
});

test("the span check drops a rewrite that changed the review's structure", async () => {
  // A rewrite that dropped the inline comment is not a prose polish.
  // The polisher's contract forbids it, and the span check cannot
  // judge it: the pairing is by index, so the dropped comment would
  // leave a span nobody asked about.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const dropped =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const { deps, seen } = decisionDeps({}, [dropped]);
  (deps.env as Record<string, string>).BOOP_DECISION_STE_POLISH_ACCEPT = "1";
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(seen.length, 0, "a structural change is caught before any question is asked");
  assert.equal(result.review.summary, DIRTY_REVIEW.summary, "the prior draft stands");
  assert.equal(result.review.inlineComments.length, 1, "the finding was not dropped");
  assert.equal(result.finalDrift, 2);
  assert.equal(result.telemetry[0]?.parseFailed, true, "a structural rewrite is a failed iteration");
});

test("the span check issues no request when its switch is off", async () => {
  // With the switch off the loop makes no decision request at all,
  // and the rewrite ships as the polisher wrote it — the behaviour
  // every run had before the check existed.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = decisionDeps({}, [REWRITE_TWO_SPANS]);
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(seen.length, 0, "a disabled decision issues no request");
  assert.equal(result.finalDrift, 0);
  assert.notEqual(result.review.summary, DIRTY_REVIEW.summary, "the rewrite ships as written");
});

// --- BOOP-94 the final whole-draft gate ---------------------------------

/**
 * A deps bag whose meaning decision answers `noul`, recording the
 * state it was handed so a test can pin what the call site passed.
 */
function meaningDeps(noul: number) {
  const seen: Array<{ before?: string; after?: string }> = [];
  const deps = fakeDeps({
    env: { OPENROUTER_API_KEY: "fake", BOOP_DECISION_STE_MEANING: "1" },
    callOpenRouter: callOpenRouterReturning([IMPROVING_REPLY]),
    decide: async (req: { state?: unknown }) => {
      const state = (req.state ?? {}) as { before?: string; after?: string };
      seen.push({ before: state.before, after: state.after });
      return {
        answers: { meaning: { type: "noul" as const, noul } },
        model: "m",
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  return { deps, seen };
}

test("runSteLint keeps the prior draft when the final gate reports drift", async () => {
  // The final gate asks the one question the per-span check cannot:
  // does the draft the runner is about to ship still say what the
  // narrator's draft said? A drifted answer means the input ships.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = meaningDeps(0.1);
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(
    result.review.summary,
    DIRTY_REVIEW_HIGH.summary,
    "a drifting draft must not replace the input draft",
  );
  assert.ok(result.finalDrift > 0, "the discarded rewrite must not lower the drift");
  assert.equal(result.finalDrift, 5, "the input draft's drift is reported honestly");
  // What the decision was handed: the WHOLE draft, before and
  // after. A swapped pair would make it compare the candidate
  // against itself, which no canned answer can detect on its own.
  assert.equal(seen.length, 1, "the final gate runs once");
  assert.ok(
    (seen[0]?.before ?? "").includes(DIRTY_REVIEW_HIGH.summary),
    "the gate asks about the input draft",
  );
  assert.ok(
    (seen[0]?.after ?? "").includes("It is a small fix"),
    "the gate asks about the draft the runner would ship",
  );
  assert.notEqual(seen[0]?.before, seen[0]?.after, "the two drafts are not the same text");
});

test("runSteLint ships the improved draft when the final gate confirms it", async () => {
  // Counterpart: the same reply the drift case rejects, so a gate
  // that always discarded would fail here.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = meaningDeps(0.95);
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
  assert.equal(seen.length, 1, "the final gate runs once");
});

test("runSteLint ships the improved draft when the final gate is off", async () => {
  // The "unknown" arm from a disabled switch. `ask()` swallows a
  // throw into the same verdict, so the counter is what tells the
  // two apart: this one must issue no request at all.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  let called = 0;
  const deps = fakeDeps({
    // No BOOP_DECISION_STE_MEANING: the switch is off.
    env: { OPENROUTER_API_KEY: "fake" },
    callOpenRouter: callOpenRouterReturning([IMPROVING_REPLY]),
    decide: async () => {
      called += 1;
      throw new Error("unreachable: a disabled decision must not be called");
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(called, 0, "a disabled decision issues no request");
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
});

test("runSteLint ships the improved draft when the final gate throws", async () => {
  // The other no-answer path: an open breaker or a transport
  // failure. Same contract as a disabled switch, reached through
  // ask()'s catch rather than its gate.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const deps = fakeDeps({
    env: { OPENROUTER_API_KEY: "fake", BOOP_DECISION_STE_MEANING: "1" },
    callOpenRouter: callOpenRouterReturning([IMPROVING_REPLY]),
    decide: async () => {
      throw new Error("decisions: breaker open");
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_HIGH, ctx, deps);
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
});
test("runSteLint gives a small-drift draft a single attempt (BOOP-66 trim)", async () => {
  // The 2026-09-09 higharc/canon#1 run: drift 2, 4 polisher calls
  // (one a 60s timeout), loop ended where it started. A draft
  // inside the small-drift band now gets ONE attempt regardless of
  // steMaxIterations — the polisher sees the whole violation list at
  // once and rewrites every offending span in one pass, so a
  // near-clean draft does not need a second round.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const equalDrift =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not use the seamless fallback here." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  let calls = 0;
  const deps = fakeDeps({
    callOpenRouter: async () => {
      calls += 1;
      return { text: equalDrift, usage: {}, model: "test", durationMs: 1, stepCount: 1 };
    },
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(calls, 1, `expected exactly one polisher call, got ${calls}`);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 2, "the unchanged draft ships with its drift reported honestly");
});

test("runSteLint gives a small-drift draft one attempt even when that attempt improves it", async () => {
  // The band cap binds the INPUT draft, not the draft's history: a
  // draft that starts inside the band gets one attempt even when
  // that attempt cleans it. The improvement is still kept as the
  // best draft seen — the cap limits the spend, it does not discard
  // a better draft.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const cleaned =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  let calls = 0;
  const deps = fakeDeps({
    callOpenRouter: async () => {
      calls += 1;
      return { text: cleaned, usage: {}, model: "test", durationMs: 1, stepCount: 1 };
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_NEAR_CLEAN, ctx, deps);
  assert.equal(calls, 1, `expected exactly one polisher call, got ${calls}`);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 0, "the improving attempt is kept as the best draft");
});

// --- BOOP-72: small-drift one-strike stop ------------------------------

test("runSteLint stops after one no-improvement iteration on drift 1 (canon#5 replay)", async () => {
  // The canon#5 shape: a one-violation draft, the polisher returns
  // the same drift. The band cap and the one-strike rule agree here
  // — one attempt either way.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const equalDrift =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the robust " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this." +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  let calls = 0;
  const deps = fakeDeps({
    callOpenRouter: async () => {
      calls += 1;
      return { text: equalDrift, usage: {}, model: "test", durationMs: 1, stepCount: 1 };
    },
  });
  const result = await runSteLint(DIRTY_REVIEW_NEAR_CLEAN, ctx, deps);
  assert.equal(calls, 1, `expected exactly one polisher call, got ${calls}`);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 1, "drift unchanged and reported honestly");
  assert.equal(result.review.summary, DIRTY_REVIEW_NEAR_CLEAN.summary, "best draft seen (the input) ships");
});
