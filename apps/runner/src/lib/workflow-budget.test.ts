import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adversaryTrapsSubStage,
  checklistUpdatesForStage,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  tightenCallCeiling,
} from "./workflow.ts";
import { steLintPolisherSubStage } from "./workflow_end_stages.ts";
import {
  MIN_CALL_CEILING_MS,
  MODULE_LOAD_AT_MS,
  REVIEW_BUDGET_RESERVE_MS,
  computeRunBudget,
  remainingBudgetMs,
} from "./budget.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";
import { fakeCtx, fakeReview, recordingDeps } from "./workflow_test_helpers.ts";

// BOOP-455: a re-review that spends its wall clock adjudicating prior
// findings was dying at the Job's activeDeadlineSeconds with a
// completed pipeline that never posted its summary. The runner now
// receives the deadline (BOOP_JOB_DEADLINE_SECS) and skips the
// optional polish stages — adversary-traps, the STE polisher loop —
// when the remaining budget runs low, so narrate + the summary POST
// always land.

// The instant the mocked clock stands still on. A fixture and the
// code under test read the clock at two different instants, so the
// remaining budget one of them computes is a little under the
// other's number — milliseconds on a healthy machine, a whole second
// on a stalled CI runner. Mocking the Date makes that gap zero, so a
// fixture can assert an exact budget and a gate can be bracketed
// tightly. Any fixed value works: these tests only compare the
// budget the code computes against the number the fixture states.
const FROZEN_NOW_MS = 1_700_000_000_000;

// --- computeRunBudget -----------------------------------------------------

test("computeRunBudget turns the Job deadline into the stage budget, no runner cap", () => {
  // 1800s (the first-review default) → 1800*1000 - the reserve.
  const first = computeRunBudget(1800, 1000);
  assert.equal(first?.budgetMs, 1800_000 - REVIEW_BUDGET_RESERVE_MS);
  assert.equal(first?.startedAt, 1000);
  // No runner-side cap: the receiver's resolveJobDeadlineSecs is the
  // one deadline decision, so the 2700s re-review ceiling and a
  // 3600s tenant override budget the time the receiver actually
  // granted — capping here would starve narrate on the 45-min
  // re-review Jobs the fix created (BOOP-455 review follow-up).
  assert.equal(computeRunBudget(2700, 1000)?.budgetMs, 2700_000 - REVIEW_BUDGET_RESERVE_MS);
  assert.equal(computeRunBudget(3600, 1000)?.budgetMs, 3600_000 - REVIEW_BUDGET_RESERVE_MS);
});

test("computeRunBudget returns null when there is no usable budget signal", () => {
  // unset/zero (local runs, an older receiver) — every stage runs.
  assert.equal(computeRunBudget(0), null);
  assert.equal(computeRunBudget(-1), null);
  // NaN (a corrupt env value) — no budget signal, not a crash.
  assert.equal(computeRunBudget(Number.NaN), null);
  // A deadline inside the reserve leaves nothing to review with —
  // no budget is a more honest signal than a negative one.
  assert.equal(computeRunBudget(100), null);
});

test("computeRunBudget's default clock anchors at module load, not at the call site", async () => {
  // The default now is MODULE_LOAD_AT_MS (module load), the closest
  // anchor to the Job's activeDeadlineSeconds origin the runner can
  // observe. Every other computeRunBudget test passes an explicit
  // now, so a revert to Date.now() would pass the suite and quietly
  // restore the runStages-anchored clock — this pins it. The short
  // timer makes the equality a real discriminator, not a lucky one: a
  // reverted Date.now() reads one clock, so a call landing in the
  // module-load millisecond would still pass; a few milliseconds of
  // drift cannot.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(computeRunBudget(1800)?.startedAt, MODULE_LOAD_AT_MS);
});

test("remainingBudgetMs counts down from the budget", () => {
  const budget = { startedAt: 1000, budgetMs: 1000 };
  assert.equal(remainingBudgetMs(budget, 1000), 1000);
  assert.equal(remainingBudgetMs(budget, 2000), 0);
  assert.equal(remainingBudgetMs(budget, 3000), -1000);
});

// --- the adversary-traps skip ----------------------------------------------

test("the trap sub-stage skips when the run's wall-clock budget is spent (BOOP-455)", async () => {
  let called = false;
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const state: Record<string, unknown> = {
    findings: [],
    rejectedFindings: [],
    // remaining = 1000 - 1000 = 0 → the reserve is spent.
    runBudget: { startedAt: Date.now() - 1000, budgetMs: 1000 },
  };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    {
      adversaryTrapPass: async () => {
        called = true;
        return { traps: [], suppressed: 0, ran: true };
      },
    },
    state as never,
  );
  assert.equal(called, false, "the pass must not run once the reserve is spent");
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: false,
    generated: 0,
    suppressed: 0,
    rejected: 0,
    reason: "skipped: review time budget low (BOOP-455)",
  });
  assert.deepEqual(state.findings, []);
});

test("the switch-off skip wins over the budget skip (BOOP-455)", async () => {
  // The switch check runs before the budget gate: when the adversary
  // pass is switched off, the switch — not the budget — is the real
  // reason nothing ran, and a spent budget must never mask it. The
  // pass defaults to on (adversaryEnabled falls through to
  // isDecisionEnabled), so the switch must be explicitly set to "0".
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "0" },
  } as unknown as Deps;
  const state: Record<string, unknown> = {
    findings: [],
    rejectedFindings: [],
    // Budget fully spent — irrelevant, because the switch is off.
    runBudget: { startedAt: Date.now() - 1000, budgetMs: 1000 },
  };
  // No override: the switch check (`!overrides.adversaryTrapPass &&
  // !adversaryEnabled(env)`) can only fire when the override is
  // absent, so an override here would bypass the path under test.
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    {} as never,
    state as never,
  );
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: false,
    generated: 0,
    suppressed: 0,
    rejected: 0,
  });
});

test("the trap sub-stage runs with budget remaining, and the skip reason is absent (BOOP-455)", async () => {
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const trap: Finding = {
    id: "TRAP-1",
    expert: "adversary-trap",
    severity: "follow-up",
    title: "Hidden trap",
    body: "The handler swallows the cancellation error and returns success.",
    path: "src/a.ts",
    line: 10,
    adversaryGenerated: true,
  };
  const state: Record<string, unknown> = {
    findings: [],
    rejectedFindings: [],
    // 10 min clears the 2-min traps worst case — this test pins the
    // ran path, not the skip path.
    runBudget: { startedAt: Date.now(), budgetMs: 10 * 60_000 },
  };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: async () => ({ traps: [trap], suppressed: 0, ran: true }) },
    state as never,
  );
  assert.deepEqual((state.findings as Finding[]).map((f) => f.id), ["TRAP-1"]);
  const summary = state.adversaryTrapSummary as { ran?: boolean; reason?: string };
  assert.equal(summary.reason, undefined, "a ran pass must not carry a skip reason");
  assert.equal(summary.ran, true);
});

test("the trap sub-stage runs when the run carries no budget signal (BOOP-455)", async () => {
  // No budget signal (local runs, an older receiver) — every stage
  // runs; the budget skip is a re-review deadline behaviour, not a
  // gate the pipeline silently adopts.
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  const state: Record<string, unknown> = { findings: [], rejectedFindings: [] };
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: async () => ({ traps: [], suppressed: 0, ran: true }) },
    state as never,
  );
  assert.deepEqual(state.adversaryTrapSummary, {
    ran: true,
    generated: 0,
    suppressed: 0,
    rejected: 0,
  });
});

// --- the STE polisher skip --------------------------------------------------

test("the ste polisher skips when the run's wall-clock budget is spent (BOOP-455)", async () => {
  let called = false;
  const calls: string[] = [];
  const deps = {
    log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
    errlog: () => {},
    env: {},
  } as unknown as Deps;
  const state: Record<string, unknown> = {
    review: fakeReview(),
    steDriftCount: 3,
    // remaining = 1000 - 1000 = 0 → the reserve is spent.
    runBudget: { startedAt: Date.now() - 1000, budgetMs: 1000 },
  };
  await steLintPolisherSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    {
      runSteLint: async (review) => {
        called = true;
        return { review, iterations: 0, finalDrift: 0, telemetry: [] };
      },
    },
    state as never,
  );
  assert.equal(called, false, "the polish loop must not run once the reserve is spent");
  assert.equal(state.stePolisherIterations, undefined);
  assert.ok(
    calls.includes("ste-lint-polisher: skipped: review time budget low"),
    `expected the skip log line, got ${JSON.stringify(calls)}`,
  );
});

test("the ste polisher runs with budget remaining (BOOP-455)", async () => {
  const deps = {
    log: () => {},
    errlog: () => {},
    env: {},
  } as unknown as Deps;
  const state: Record<string, unknown> = {
    review: fakeReview(),
    steDriftCount: 3,
    // 10 min clears the 5-iteration × 60s polisher worst case — this
    // test pins the ran path, not the skip path.
    runBudget: { startedAt: Date.now(), budgetMs: 10 * 60_000 },
  };
  await steLintPolisherSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    {
      runSteLint: async (review) => ({
        review,
        iterations: 1,
        finalDrift: 1,
        telemetry: [],
      }),
    },
    state as never,
  );
  assert.equal(state.stePolisherIterations, 1);
  assert.equal(state.stePolisherFinalDrift, 1);
});

// --- the gates' specific constants (BOOP-455 review) ------------------------
//
// The fixtures above bracket the gates only from both ends — spent
// → skip, 10 min → run — so a gate pointed at the wrong constant
// (the reserve, the other gate's worst case, the spent boundary)
// would still pass. These fixtures bracket each gate against its OWN
// threshold: the skip arm sits one second under it, the run arm
// exactly on it. The gate skips when the remaining budget is
// strictly under its worst case, so the pair pins the threshold to
// a one-second window — a materially different constant (the bare
// per-iteration timeout, the other stage's worst case, the spent
// boundary, or a threshold a minute too high) fails one of the two
// arms.
//
// The clock is FROZEN in these fixtures, and that is what makes the
// bracket exact. The gate reads the clock at its own moment, so an
// unfrozen fixture left the remaining budget the gate sees a little
// under the fixture's number — the gap between two clock reads:
// milliseconds on a healthy machine, a whole second on a stalled CI
// runner. That gap WAS the bracket's tolerance. A run arm a second
// over the threshold false-failed whenever the two reads were more
// than a second apart, and the slack needed to absorb that left a
// threshold anywhere inside it unnoticed. Mocking the Date makes the
// remaining budget exactly the fixture's number, so the arms can sit
// a second from the threshold and the pin is exact.

test("the trap gate's threshold is the pass's own 120s worst case (BOOP-455)", async (t) => {
  // The frozen clock makes the remaining budget the gate reads
  // exactly the fixture's number (see the section header).
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const deps = {
    log: () => {},
    errlog: () => {},
    env: { BOOP_ADVERSARY_ENABLED: "1" },
  } as unknown as Deps;
  let called = false;
  const runPass = async () => {
    called = true;
    return { traps: [], suppressed: 0, ran: true };
  };
  // 120s remaining is the 120s worst case itself — the pass runs.
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: runPass },
    {
      findings: [],
      rejectedFindings: [],
      runBudget: { startedAt: Date.now(), budgetMs: 120_000 },
    } as never,
  );
  assert.equal(called, true, "120s remaining is the 120s worst case — the pass must run");
  // 119s remaining is under the worst case — the pass skips.
  called = false;
  await adversaryTrapsSubStage(
    { ...fakeCtx } as Ctx,
    deps,
    { adversaryTrapPass: runPass },
    {
      findings: [],
      rejectedFindings: [],
      runBudget: { startedAt: Date.now(), budgetMs: 119_000 },
    } as never,
  );
  assert.equal(called, false, "119s remaining is under the 120s worst case — the pass must skip");
});

test("the polisher gate's threshold is the 60s per-iteration worst case at one iteration (BOOP-455)", async (t) => {
  // One iteration makes the loop's worst case itself one minute, so
  // a remaining budget near one minute brackets the gate's constant
  // directly: 60s runs, just under skips. At one iteration the
  // product equals the bare constant, so this fixture pins the
  // per-iteration timeout — the fixture below is the one that pins
  // the multiplication.
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const ctx = { ...fakeCtx, steMaxIterations: 1 } as Ctx;
  const calls: string[] = [];
  const deps = {
    log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
    errlog: () => {},
    env: {},
  } as unknown as Deps;
  let called = false;
  const runSteLint = async (review: never) => {
    called = true;
    return { review, iterations: 0, finalDrift: 0, telemetry: [] };
  };
  // 60s remaining is the 1 × 60s worst case itself — the loop runs.
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 3,
      runBudget: { startedAt: Date.now(), budgetMs: 60_000 },
    } as never,
  );
  assert.equal(called, true, "60s remaining is the 1 × 60s worst case — the loop must run");
  // 59s remaining is under the worst case — the loop skips.
  calls.length = 0;
  called = false;
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 3,
      runBudget: { startedAt: Date.now(), budgetMs: 59_000 },
    } as never,
  );
  assert.equal(called, false, "59s remaining is under the 1 × 60s worst case — the loop must skip");
  assert.ok(
    calls.includes("ste-lint-polisher: skipped: review time budget low"),
    `expected the skip log line, got ${JSON.stringify(calls)}`,
  );
});

test("the polisher gate's threshold scales with steMaxIterations (BOOP-455)", async (t) => {
  // At the default five iterations the loop's worst case is five
  // minutes, not one. A gate that compared against
  // STE_POLISHER_TIMEOUT_MS alone would let a five-iteration loop
  // start with two minutes left and burn the reserve narrate + the
  // summary POST need — and it would still pass the one-iteration
  // fixture above, where the product equals the bare constant. This
  // bracket is the one that catches it: the skip arm's 299s
  // remaining clears a 60s gate and a 120s gate alike, so both would
  // run the loop and fail here. A threshold materially ABOVE the
  // 300s product fails the run arm for the same reason.
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const ctx = { ...fakeCtx, steMaxIterations: 5 } as Ctx;
  const calls: string[] = [];
  const deps = {
    log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
    errlog: () => {},
    env: {},
  } as unknown as Deps;
  let called = false;
  const runSteLint = async (review: never) => {
    called = true;
    return { review, iterations: 0, finalDrift: 0, telemetry: [] };
  };
  // 300s remaining is the 5 × 60s worst case itself — the loop runs.
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 3,
      runBudget: { startedAt: Date.now(), budgetMs: 300_000 },
    } as never,
  );
  assert.equal(called, true, "300s remaining is the 5 × 60s worst case — the loop must run");
  // 299s remaining is under the worst case — the loop skips.
  calls.length = 0;
  called = false;
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 3,
      runBudget: { startedAt: Date.now(), budgetMs: 299_000 },
    } as never,
  );
  assert.equal(called, false, "299s remaining is under the 5 × 60s worst case — the loop must skip");
  assert.ok(
    calls.includes("ste-lint-polisher: skipped: review time budget low"),
    `expected the skip log line, got ${JSON.stringify(calls)}`,
  );
});

test("the polisher gate follows the loop's small-drift budget (BOOP-455)", async (t) => {
  // A draft with ≤ 2 violations gets ONE attempt (BOOP-66 trim), so
  // the loop's worst case for it is one minute — not the operator's
  // five-iteration budget. The gate reads the loop's own rule: with
  // 60s left the one attempt fits, so the polish runs and the reserve
  // narrate + the summary POST need survives (the gate compares the
  // loop's worst case against the non-reserve budget, and the reserve
  // is already excluded from it). The same 59s on a normal-drift
  // draft — five attempts, five minutes — skips.
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const ctx = { ...fakeCtx, steMaxIterations: 5 } as Ctx;
  const calls: string[] = [];
  const deps = {
    log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
    errlog: () => {},
    env: {},
  } as unknown as Deps;
  let called = false;
  const runSteLint = async (review: never) => {
    called = true;
    return { review, iterations: 0, finalDrift: 0, telemetry: [] };
  };
  // 60s remaining is the 1 × 60s worst case of a small-drift draft
  // — the loop runs.
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 60_000 },
    } as never,
  );
  assert.equal(called, true, "60s remaining covers a small-drift draft's single attempt — the loop must run");
  // 59s remaining is under it — the loop skips.
  calls.length = 0;
  called = false;
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 59_000 },
    } as never,
  );
  assert.equal(called, false, "59s remaining is under a small-drift draft's single attempt — the loop must skip");
  // The same 59s on a normal-drift draft: five attempts, five
  // minutes — skips for the same reason, so the gate is not just
  // reading a smaller number for every draft.
  called = false;
  await steLintPolisherSubStage(
    ctx,
    deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 3,
      runBudget: { startedAt: Date.now(), budgetMs: 59_000 },
    } as never,
  );
  assert.equal(called, false, "59s remaining is under a normal-drift draft's five attempts — the loop must skip");
});

test("the polisher gate counts the meaning check when it is armed (BOOP-455)", async (t) => {
  // Every successful rewrite is followed by a meaning check, so an
  // armed check (BOOP_DECISION_STE_MEANING=1) adds its decision
  // budget to each attempt: 60s of polisher call plus 20s of
  // decision call. A gate that left the check out would let an
  // attempt start with 79s left and take 80s — eating the reserve
  // narrate + the summary POST need. With the check armed the
  // small-drift bound is 80s, so 79s skips and 80s runs.
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const ctx = { ...fakeCtx, steMaxIterations: 5 } as Ctx;
  const calls: string[] = [];
  const armedDeps = {
    log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
    errlog: () => {},
    env: { BOOP_DECISION_STE_MEANING: "1" },
  } as unknown as Deps;
  let called = false;
  const runSteLint = async (review: never) => {
    called = true;
    return { review, iterations: 0, finalDrift: 0, telemetry: [] };
  };
  // 80s remaining is the 1 × 80s worst case of an armed small-drift
  // draft — the loop runs.
  await steLintPolisherSubStage(
    ctx,
    armedDeps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 80_000 },
    } as never,
  );
  assert.equal(called, true, "80s remaining covers one armed attempt — the loop must run");
  // 79s remaining is under it — the loop skips.
  calls.length = 0;
  called = false;
  await steLintPolisherSubStage(
    ctx,
    armedDeps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 79_000 },
    } as never,
  );
  assert.equal(called, false, "79s remaining is under one armed attempt — the loop must skip");
  // The same 79s with the check OFF: one attempt at 60s fits, so the
  // loop runs. The gate counts the check only when it runs.
  called = false;
  await steLintPolisherSubStage(
    ctx,
    {
      log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
      errlog: () => {},
      env: {},
    } as unknown as Deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 79_000 },
    } as never,
  );
  assert.equal(called, true, "79s remaining covers one unarmed attempt — the loop must run");
  // The module-wide brake disarms the check even when the
  // per-decision switch is on: 79s is enough again.
  called = false;
  await steLintPolisherSubStage(
    ctx,
    {
      log: (stage: string, msg: string) => calls.push(`${stage}: ${msg}`),
      errlog: () => {},
      env: { BOOP_DECISION_STE_MEANING: "1", BOOP_DECISIONS_ENABLED: "0" },
    } as unknown as Deps,
    { runSteLint },
    {
      review: fakeReview(),
      steDriftCount: 1,
      runBudget: { startedAt: Date.now(), budgetMs: 79_000 },
    } as never,
  );
  assert.equal(called, true, "the global brake disarms the check — 79s covers one attempt");
});

// --- the per-call SDK ceiling tightens to the budget ------------------------

test("tightenCallCeiling lowers the shared SDK ceiling to the remaining budget", (t) => {
  // A stage starting late with the 25-min default ceiling would be
  // killed by the kubelet mid-call; the runner's own timeout must
  // fire first (run 777-8dda045 died mid-narrate).
  //
  // The frozen clock makes the remaining budget exact. The fixture
  // and the ceiling read the clock at two different instants, and a
  // millisecond between them moved the ceiling off the 3-minute mark
  // — a flake in an exact assertion.
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW_MS });
  const ctx = { ...fakeCtx, runnerCallTimeoutMs: 25 * 60_000 } as Ctx;
  const deps = {} as Deps;
  tightenCallCeiling(
    { runBudget: { startedAt: Date.now() - 27 * 60_000, budgetMs: 30 * 60_000 } } as State,
    ctx,
    deps,
  );
  assert.equal(deps.timeoutMs, 3 * 60_000, "the ceiling is the remaining budget");
});

test("tightenCallCeiling never raises an operator's tighter setting", () => {
  const ctx = { ...fakeCtx, runnerCallTimeoutMs: 60_000 } as Ctx;
  const deps = { timeoutMs: 30_000 } as Deps;
  tightenCallCeiling(
    { runBudget: { startedAt: Date.now(), budgetMs: 10 * 60_000 } } as State,
    ctx,
    deps,
  );
  assert.equal(deps.timeoutMs, 30_000, "the tighter setting stands");
});

test("tightenCallCeiling floors the ceiling so a call can still be issued", () => {
  const ctx = { ...fakeCtx, runnerCallTimeoutMs: 25 * 60_000 } as Ctx;
  const deps = {} as Deps;
  tightenCallCeiling(
    { runBudget: { startedAt: Date.now() - 9_999_000, budgetMs: 10_000_000 } } as State,
    ctx,
    deps,
  );
  assert.equal(deps.timeoutMs, MIN_CALL_CEILING_MS, "a 1s remaining budget floors at the minimum ceiling");
});

test("tightenCallCeiling leaves deps alone when there is no budget signal", () => {
  const ctx = { ...fakeCtx, runnerCallTimeoutMs: 25 * 60_000 } as Ctx;
  const deps = {} as Deps;
  tightenCallCeiling({} as State, ctx, deps);
  assert.equal(deps.timeoutMs, undefined, "no budget signal → no tightening");
});

test("runStages stamps the budget on deps so the dispatch pool can bound its calls", async () => {
  // The expert calls set their own per-call timeout (the 15-min
  // expert ceiling), so they never inherit the budget-tightened
  // `deps.timeoutMs` this file pins above. The dispatch pool needs
  // the budget itself, and `deps` is how every stage reads the
  // run's context.
  const calls = { createComment: [] as unknown[], createReviewComment: [] as unknown[] };
  const octokit = {
    calls,
    rest: {
      issues: {
        createComment: async (args: { body: string }) => {
          calls.createComment.push(args);
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args: unknown) => {
          calls.createReviewComment.push(args);
          return { data: { id: 1 } };
        },
      },
    },
  };
  const deps = recordingDeps({
    postStatus: async () => {},
    setOctokit: () => {},
    cloneRepo: async () => {},
  }) as Deps;
  const ctx = { ...fakeCtx, jobDeadlineSecs: 1800 };
  const state: Record<string, unknown> = {};
  await runStages(
    ctx,
    deps,
    {
      makeOctokit: () => octokit,
      classify: async () => ({ type: "feature", confidence: "high" }),
      pickExperts: () => ["stub-expert"],
      runExperts: async () => [
        {
          id: "f1",
          expert: "stub-expert",
          severity: "follow-up",
          title: "A finding",
          body: "This body carries more than five words.",
          path: "src/a.ts",
          line: 1,
        },
      ],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      adversaryPass: async (findings) => ({
        verdicts: findings.map((f) => ({ findingId: f.id, verdict: "confirmed" })),
        aiGenerated: false,
        dropThreshold: 0.4,
        ran: true,
      }),
      adversaryTrapPass: async () => ({ traps: [], suppressed: 0, ran: true }),
      runSteLint: async (review) => ({ review, iterations: 0, finalDrift: 0, telemetry: [] }),
      runNarrator: async () => fakeReview(),
    },
    state,
  );
  assert.ok(deps.runBudget, "the budget must reach the dispatch through deps");
  assert.equal(
    deps.runBudget.budgetMs,
    1800 * 1000 - REVIEW_BUDGET_RESERVE_MS,
    "the stamped budget is the deadline minus the reserve",
  );
});

// --- the exit-criterion harness ---------------------------------------------

test("a budget-pressured run skips polish and still posts the summary (BOOP-455)", async () => {
  // The 2026-10-29 shape: a re-review spends its wall clock on the
  // dispatch adjudication and the Job's activeDeadlineSeconds kills
  // the pod before the summary POST. The harness reproduces it with
  // a 151 s deadline — 150 s of reserve plus 1 s of pipeline budget —
  // and an adversary pass that burns the last second. The trap pass
  // and the polisher must skip, narrate must run, and the summary
  // comment must land.
  const calls = { createComment: [], createReviewComment: [] };
  const octokit = {
    calls,
    rest: {
      issues: {
        createComment: async (args) => {
          calls.createComment.push(args);
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          calls.createReviewComment.push(args);
          return { data: { id: 1 } };
        },
      },
    },
  };
  let trapPassCalled = false;
  let polisherCalled = false;
  let narratorCalled = false;
  let narratorCeiling: number | null = null;
  const deps = recordingDeps({
    postStatus: async () => {},
    setOctokit: () => {},
    cloneRepo: async () => {},
  });
  const ctx = { ...fakeCtx, jobDeadlineSecs: 151 };
  const state: Record<string, unknown> = {};
  await runStages(ctx, deps, {
    makeOctokit: () => octokit,
    classify: async () => ({ type: "feature", confidence: "high" }),
    pickExperts: () => ["stub-expert"],
    runExperts: async () => [
      {
        id: "f1",
        expert: "stub-expert",
        severity: "follow-up",
        title: "A finding",
        body: "This body carries more than five words.",
        path: "src/a.ts",
        line: 1,
      },
    ],
    gather: (f) => f,
    metaReview: async () => ({ reDispatch: [] }),
    adversaryPass: async (findings) => {
      // The adjudication burned the pipeline's second.
      await new Promise((r) => setTimeout(r, 1100));
      return {
        verdicts: findings.map((f) => ({ findingId: f.id, verdict: "confirmed" })),
        aiGenerated: false,
        dropThreshold: 0.4,
        ran: true,
      };
    },
    adversaryTrapPass: async () => {
      trapPassCalled = true;
      return { traps: [], suppressed: 0, ran: true };
    },
    runSteLint: async (review) => {
      polisherCalled = true;
      return { review, iterations: 0, finalDrift: 0, telemetry: [] };
    },
    runNarrator: async (_apiKey, _ctx, d) => {
      narratorCalled = true;
      narratorCeiling = typeof d.timeoutMs === "number" ? d.timeoutMs : null;
      return fakeReview();
    },
  }, state);
  assert.equal(trapPassCalled, false, "the trap pass must skip under budget pressure");
  assert.equal(polisherCalled, false, "the polish loop must skip under budget pressure");
  assert.equal(narratorCalled, true, "narrate must still run — it is the summary's source");
  assert.equal(narratorCeiling, MIN_CALL_CEILING_MS, "the narrator's ceiling is the budget floor");
  const trapSummary = state.adversaryTrapSummary as { ran?: boolean; reason?: string };
  assert.equal(trapSummary?.ran, false);
  assert.match(trapSummary?.reason ?? "", /skipped: review time budget low/);
  // The exit criterion: the summary comment landed with the head-SHA
  // marker, and the inline the review declared posted too.
  assert.equal(calls.createComment.length, 1, "the summary comment must post");
  assert.match(calls.createComment[0].body, /boop-head-sha/);
  assert.equal(calls.createReviewComment.length, 1);
});

// --- the checklist stays honest on a skipped stage --------------------------

test("a budget-skipped polisher leaves the write row closed by the mechanical stage", async () => {
  // The checklist's write row is set done by the ste-lint pair; the
  // mechanical stage passes regardless of the polisher's budget skip,
  // so the row closes with the confidence detail and never hangs in
  // in_progress behind a skipped stage (BOOP-455).
  const state = {
    review: { summary: "s", inlineComments: [], confidence: "high" },
  } as unknown as State;
  const updates = checklistUpdatesForStage({ ...fakeCtx } as Ctx, state, "ste-lint-mechanical");
  assert.deepEqual(updates, {
    write: { state: "done", detail: "high confidence" },
  });
});

// --- the sub-workflow still passes under a fresh budget ----------------------

test("the review sub-workflow passes the polisher stage with budget remaining", async () => {
  const ctx = { ...fakeCtx, jobDeadlineSecs: 2700 };
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    steDriftCount: 3,
    runBudget: { startedAt: Date.now(), budgetMs: 10 * 60_000 },
    review: {
      summary: "## Summary\n\nThe runner lints prose.\n",
      inlineComments: [],
      confidence: "high",
      parseError: null,
    },
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES.filter((s) => s.id === "ste-lint-polisher"),
    ctx,
    deps,
    {
      runSteLint: async (review) => ({ review, iterations: 0, finalDrift: 1, telemetry: [] }),
    },
    state,
  );
  assert.ok(
    (state.sub as Record<string, string[]>).sniff.includes("ste-lint-polisher"),
    "the polisher stage must pass when the budget has room",
  );
  // The walk tightened the shared SDK ceiling to the budget (the
  // fixture ctx carries the 25-min default, the budget has 10 min
  // remaining; a ms of clock drift between the fixture's Date.now()
  // and the walk's tightening makes the exact value 600_000 or 1 less).
  assert.ok(
    typeof deps.timeoutMs === "number" &&
      deps.timeoutMs <= 600_000 &&
      deps.timeoutMs > 599_000,
    `expected the ceiling tightened to ~600_000, got ${deps.timeoutMs}`,
  );
});
