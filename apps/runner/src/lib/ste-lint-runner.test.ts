import { test } from "node:test";
import assert from "node:assert/strict";

import {
  POLISHER_NO_IMPROVEMENT_MARKER,
  POLISHER_SMALL_DRIFT,
  POLISHER_SMALL_DRIFT_MAX_ITERATIONS,
  polisherIterationBudget,
  runSteLint,
  stePolisherAttemptMs,
} from "./ste-lint-runner.ts";
import { parseReviewOutput } from "./openrouter/parser.ts";
import { countDrift, lintReview } from "./ste-lint.ts";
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
      "It's a small fix for the runner. The check passes and the " +
      "test runner cleans up after itself when the run finishes. " +
      "Don't ship it without the flag; the exit code won't lie.\n\n" +
      "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
      "=== INLINE COMMENTS ===\n" +
      "src/foo.ts:1: Don't do this.\n" +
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
//      count (plateau).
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
    "a small-drift draft gets the two-attempt cap",
  );
  assert.equal(polisherIterationBudget(5, POLISHER_SMALL_DRIFT + 1), 5, "a normal draft keeps the operator's budget");
  // The operator's budget can be smaller than the cap.
  assert.equal(polisherIterationBudget(1, 0), 1, "the cap never raises the operator's budget");
  // An unknown drift count falls back to the full budget — the
  // conservative bound.
  assert.equal(polisherIterationBudget(5, undefined), 5);
});

test("stePolisherAttemptMs counts the meaning check only when it is armed", () => {
  // One attempt is the polisher call plus, when the meaning check is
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
    stePolisherAttemptMs({ BOOP_DECISION_STE_MEANING: "1" }),
    STE_POLISHER_TIMEOUT_MS + DECISION_RETRY_BUDGET_MS,
    "an armed check adds its decision budget to every attempt",
  );
  // The module-wide brake wins over the per-decision switch.
  assert.equal(
    stePolisherAttemptMs({ BOOP_DECISION_STE_MEANING: "1", BOOP_DECISIONS_ENABLED: "0" }),
    STE_POLISHER_TIMEOUT_MS,
    "the global brake disarms the check",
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
    githubAppId: "1",
    githubAppInstallationId: "1",
    privateKeyPath: "/fake/pk",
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
    rtk: undefined,
    log: () => {},
    errlog: () => {},
    env: { OPENROUTER_API_KEY: "fake" },
    paths: { repoDir: "/work/repo", configSrc: "/fake/config" },
    retries: { skill: 1, lens: 1 },
    ...overrides,
  };
}

// A review with no drift — the loop must skip without
// calling the SDK.
const CLEAN_REVIEW = parseReviewOutput(
  "=== SUMMARY ===\n## Summary\nThe runner parses output and lints prose.\n=== INLINE COMMENTS ===\n=== CONFIDENCE ===\nhigh\n=== END ===",
);

// A review with one contraction — the polisher must rewrite
// it. The summary is intentionally > 200 bytes (parseReviewOutput's
// floor) and includes a heading so it passes the shape check.
const DIRTY_REVIEW = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

// An advisory-only draft: "linked to" is §14 (weak alone). It has no
// hard violation, so the loop must skip and report zero drift.
const ADVISORY_ONLY = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "The outage was linked to the DNS change. The rollback removed the " +
    "bad row before the queue drained. The retry loop kept running until " +
    "the backlog cleared, and the dashboard showed the queue depth " +
    "returning to zero.\n" +
    "=== INLINE COMMENTS ===\n" +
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
  // The polisher rewrites both contractions on the first
  // iteration; the response is a valid structured block in
  // the same shape so parseReviewOutput accepts it.
  const reply =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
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
  // starts at drift 2 (small-drift regime). BOOP-72: one
  // no-improvement iteration is already the strongest signal
  // the model cannot fix the draft — the canon#5 run burned
  // both small-drift iterations to ship it unchanged. The loop
  // must stop after the first.
  const reply =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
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
  // DIRTY_REVIEW has two contractions ("It's", "Don't").
  // No best update happens (clean rewrite would have
  // broken the test's no-improvement scenario), so
  // finalDrift stays at the input drift count.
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
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([equalDrift, equalDrift, equalDrift]),
  });
  const result = await runSteLint(DIRTY_REVIEW_3, ctx, deps);
  // Iter 1: no improvement (plateau 1, normal regime keeps
  // going). Iter 2: no improvement (plateau 2, stop).
  assert.equal(result.iterations, 2, `expected plateau stop at iter 2, got ${result.iterations}`);
  assert.equal(result.finalDrift, countDriftOfInput, "drift must be unchanged from input");
});

test("runSteLint respects the iteration budget and returns the best review", async () => {
  // Threshold 1 (not 0): the first iteration rewrites
  // "It's" -> "It is" and "Don't" -> "Do not" so the reply
  // has 0 drift; the loop exits because drift <= threshold.
  // The second iteration's broken reply never runs.
  const ctx = fakeCtx({ steMaxDrift: 1, steMaxIterations: 2 });
  const improved =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const broken = "this is not a valid structured block at all";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([improved, broken]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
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
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const broken = "this is not a valid structured block at all";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([broken, broken, broken]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Iterations 1 and 2 failed consecutively; the loop stopped
  // before iteration 3.
  assert.equal(result.iterations, 2, `expected 2-iteration stop, got ${result.iterations}`);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary);
  // Every ran iteration is flagged parseFailed so the dashboard
  // can graph "polisher transient failures" separately from
  // "polisher tried and didn't improve".
  for (const it of result.telemetry) {
    assert.equal(it.parseFailed, true);
  }
});

// BOOP-66: a review with drift > POLISHER_SMALL_DRIFT so the
// transient-failure logic below exercises the FULL iteration
// budget (small-drift drafts are capped at 2 iterations — use
// DIRTY_REVIEW for those tests).
const DIRTY_REVIEW_3 = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

test("runSteLint keeps iterating when failures do not repeat consecutively", async () => {
  // The failure stop needs TWO consecutive failures. A single
  // failure followed by a success resets the counter, so one
  // transient OpenRouter blip never shortens the loop
  // (preserving the boop-214-v2-10 fix's intent for transient
  // failures). Threshold -1 keeps the loop from breaking on the
  // threshold; plateau needs two no-improvement iterations.
  // Uses a drift-3 review so the BOOP-66 small-drift budget cap
  // does not bind — this test exercises the full-budget path.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  // The rewrite fixes ONE contraction (drift 5 -> 4) and stays
  // above the small-drift band. A rewrite that dropped to drift 0
  // would put the loop in the small-drift regime, where one
  // no-improvement iteration ends it — that would test the
  // plateau rule, not this test's subject.
  const partialRewrite =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW_3, ctx, deps);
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
  // drift 1: one contraction in the summary, a clean inline.
  const almostClean =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW_3, ctx, deps);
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
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  // Drift 5, the DIRTY_REVIEW_3 shape (that constant's name
  // predates its measured count) — OUTSIDE the small-drift band,
  // so an `after`-based band read would keep the loop on the
  // normal two-iteration plateau.
  const regressed =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes. " +
    "Don't ship it without the flag; the exit code won't lie.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW_3, ctx, deps);
  assert.equal(
    result.iterations,
    2,
    `the regressed latest draft must not extend the loop past the band, got ${result.iterations}`,
  );
  assert.equal(result.finalDrift, 1, "the best draft seen is the drift-1 rewrite");
  assert.match(result.review.summary, /It is a small fix for the runner/);
  assert.doesNotMatch(
    result.review.summary,
    /\bit's\b/i,
    "must return the drift-1 best, not the regressed last draft",
  );
});

test("runSteLint returns the improved version after a non-improving iteration", async () => {
  // Iteration 1 fails to parse; iteration 2 succeeds with
  // a clean rewrite. The loop must keep the iter-2 result.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const improved =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Iter 1: broken (no improvement, plateau=1).
  // Iter 2: clean rewrite (drift=0 <= threshold, break).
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
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // First iteration throws; second succeeds. The loop
  // continues past the throw because the failure is on the
  // parse side, not a contract violation.
  assert.equal(result.iterations, 2);
  assert.equal(result.finalDrift, 0);
});

test("runSteLint returns the best version seen, not the last version", async () => {
  // The runner must keep the lowest-drift version seen, not
  // the last version produced. Iter 1 produces a clean
  // rewrite (drift 3 -> 0). Iter 2 produces a parseable but
  // regressed rewrite (drift 3 -> 1). Iter 3 produces the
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
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  // Regressed: one contraction ("it's") left in the summary.
  // The mechanical linter flags exactly one violation here.
  const regressedRewrite =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and it's " +
    "the case that the runner cleans up after itself.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
  // DIRTY_REVIEW_3 (drift 3) so the BOOP-66 small-drift budget cap
  // does not bind — this test exercises best-keeping across a
  // plateau break, which needs 3 iterations.
  const result = await runSteLint(DIRTY_REVIEW_3, ctx, deps);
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
    /\bit's\b/i,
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
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const aborted = Object.assign(new Error("aborted"), { name: "AbortError" });
  const deps = fakeDeps({
    callOpenRouter: async () => {
      throw aborted;
    },
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Two aborts in a row stop the loop before iteration 3.
  assert.equal(
    result.iterations,
    2,
    `expected 2-iteration stop on consecutive aborts, got ${result.iterations}`,
  );
  // The input review is the best version seen (no
  // successful iteration produced a candidate).
  assert.equal(result.review.summary, DIRTY_REVIEW.summary);
  assert.equal(result.finalDrift, 2);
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
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Final drift stays at the input drift (no successful
  // iteration replaced it).
  assert.ok(result.finalDrift > ctx.steMaxDrift);
  // The runner still returns a Review — not throws, not
  // null — so the workflow's downstream stages have
  // something to post.
  assert.ok(result.review);
  assert.equal(result.review.summary, DIRTY_REVIEW.summary);
});
// --- BOOP-94 meaning drift at the call site -----------------------------
//
// `hasSameClaims` is unit-tested in decisions.new.test.ts. What
// only this file can pin is what runSteLint DOES with each arm,
// because the guard that consumes the verdict is here and nowhere
// else — and what it hands the decision, which only the `decide`
// stub can see.
//
// What each mutation costs, so these names claim no more than
// they pin:
//   - `if (meaning === "drifted")` → `if (!meaning)`: with three
//     non-empty strings `!meaning` is false everywhere, so the
//     drifted case fails and the three accept cases still pass.
//   - the union → `boolean | null`: all three no-answer cases
//     discard, so the switch-off and throwing cases fail.
//   - swapping `hasSameClaims(prior, candidate)`'s arguments, or
//     dropping one: the drift case fails on its observed state.

/** A polisher reply that fixes DIRTY_REVIEW's contraction. */
const IMPROVING_REPLY =
  "=== SUMMARY ===\n" +
  "## Summary\n\n" +
  "It is a small fix for the runner. The check passes and the " +
  "test runner cleans up after itself when the run finishes.\n\n" +
  "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
  "=== INLINE COMMENTS ===\n" +
  "src/foo.ts:1: Do not do this.\n" +
  "=== CONFIDENCE ===\n" +
  "high\n" +
  "=== END ===";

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

test("runSteLint keeps the prior draft when the meaning check reports drift", async () => {
  // The "drifted" arm must reach the guard. A rewrite that would
  // otherwise reach the threshold is discarded because the model
  // said it dropped a claim.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = meaningDeps(0.1);
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(
    result.review.summary,
    DIRTY_REVIEW.summary,
    "a drifting rewrite must not replace the prior draft",
  );
  assert.ok(result.finalDrift > 0, "the discarded rewrite must not lower the drift");
  // What the decision was handed. A swapped pair would make it
  // compare the candidate against itself, which no canned answer
  // can detect on its own.
  assert.deepEqual(
    seen[0],
    { before: DIRTY_REVIEW.summary, after: parseReviewOutput(IMPROVING_REPLY).summary },
    "the guard must ask about the prior draft against the candidate",
  );
  // Meaning drift reuses parseFailed, so it counts against the
  // consecutive-failure stop. A guard that dropped the flag would
  // still keep the draft but would spend more iterations proving
  // it, which is the behaviour this pins.
  assert.equal(result.telemetry[0]?.parseFailed, true, "drift is a failed iteration");
  assert.equal(result.iterations, 2, "one drift plus one unparseable reply stops the loop");
  assert.ok(
    result.telemetry.every((it) => it.parseFailed),
    "no iteration in a drift run reports a clean draft",
  );
});

test("runSteLint accepts an improving rewrite when the meaning check confirms it", async () => {
  // Counterpart: the same reply the drift case rejects, so a
  // guard that always discarded would fail here.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 3 });
  const { deps, seen } = meaningDeps(0.95);
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
  assert.equal(seen[0]?.before, DIRTY_REVIEW.summary);
  assert.ok(
    (seen[0]?.after ?? "").includes("It is a small fix"),
    "the candidate is the polisher's rewrite, not the prior draft",
  );
  assert.equal(
    result.telemetry[0]?.parseFailed,
    false,
    "a confirmed rewrite is a clean iteration",
  );
});

test("runSteLint accepts an improving rewrite when the meaning decision is off", async () => {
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
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(called, 0, "a disabled decision issues no request");
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
});

test("runSteLint accepts an improving rewrite when the meaning decision throws", async () => {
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
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(result.finalDrift, 0);
  assert.ok(result.review.summary.includes("It is a small fix"));
});

test("runSteLint caps small-drift drafts at 2 iterations (BOOP-66)", async () => {
  // The 2026-09-09 higharc/canon#1 run: drift 2, 4 polisher calls
  // (one a 60s timeout), loop ended where it started. A draft
  // starting at ≤ 2 violations now gets 2 attempts regardless of
  // steMaxIterations — a single-failure iteration plus a
  // no-improvement iteration must exhaust the budget here, where
  // the pre-cap logic needed 3 iterations to reach the plateau.
  const ctx = fakeCtx({ steMaxDrift: -1, steMaxIterations: 5 });
  const equalDrift =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const deps = fakeDeps({
    callOpenRouter: callOpenRouterReturning([
      "this is broken",
      equalDrift,
      equalDrift,
      equalDrift,
    ]),
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  // Iter 1: parse failure (no plateau signal, one failure
  // still retries). Iter 2: no improvement — BOOP-72 ends
  // the small-drift loop here. The cap still applies, but the
  // no-improvement stop now fires first at the same count.
  assert.equal(result.iterations, 2, `expected small-drift budget stop, got ${result.iterations}`);
  assert.equal(result.finalDrift, 2);
});

// --- BOOP-72: small-drift one-strike stop ------------------------------

// A drift-1 draft: exactly one contraction ("It's"). The canon#5
// shape — initialDrift 1, the polisher returns the same drift.
const DIRTY_REVIEW_1 = parseReviewOutput(
  "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===",
);

test("runSteLint stops after one no-improvement iteration on drift 1 (canon#5 replay)", async () => {
  // initialDrift 1 ≤ POLISHER_SMALL_DRIFT: the first
  // no-improvement iteration ends the loop. Exactly one
  // polisher call; the unchanged draft ships with its drift
  // reported honestly.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const equalDrift =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It's a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Do not do this.\n" +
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
  const result = await runSteLint(DIRTY_REVIEW_1, ctx, deps);
  assert.equal(calls, 1, `expected exactly one polisher call, got ${calls}`);
  assert.equal(result.iterations, 1);
  assert.equal(result.finalDrift, 1, "drift unchanged and reported honestly");
  assert.equal(result.review.summary, DIRTY_REVIEW_1.summary, "best draft seen (the input) ships");
});

test("runSteLint keeps the two-iteration cap when iteration 1 improves a small-drift draft (BOOP-72)", async () => {
  // Improvement in iteration 1 (drift 2 -> 1, one contraction
  // fixed) is real progress, so the one-strike stop does not
  // fire; iteration 2's no-improvement ends the loop. Two
  // calls total — the BOOP-66 cap still binds.
  const ctx = fakeCtx({ steMaxDrift: 0, steMaxIterations: 5 });
  const halfFixed =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  const stuck =
    "=== SUMMARY ===\n" +
    "## Summary\n\n" +
    "It is a small fix for the runner. The check passes and the " +
    "test runner cleans up after itself when the run finishes.\n\n" +
    "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n| B1 | Blocking | src/foo.ts:1 | off by one |\n" +
    "=== INLINE COMMENTS ===\n" +
    "src/foo.ts:1: Don't do this.\n" +
    "=== CONFIDENCE ===\n" +
    "high\n" +
    "=== END ===";
  let calls = 0;
  const deps = fakeDeps({
    callOpenRouter: async () => {
      calls += 1;
      return { text: calls === 1 ? halfFixed : stuck, usage: {}, model: "test", durationMs: 1, stepCount: 1 };
    },
  });
  const result = await runSteLint(DIRTY_REVIEW, ctx, deps);
  assert.equal(calls, 2, "improvement in iter 1 must buy iter 2 (the cap still applies)");
  assert.equal(result.iterations, 2);
  assert.equal(result.finalDrift, 1, "the iter-1 improvement is the best draft seen");
});
