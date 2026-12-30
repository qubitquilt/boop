import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  runStages,
  runSubWorkflow,
  checklistUpdatesForStage,
  checklistStartUpdatesForStage,
  ctxWithAdjudications,
  priorAdjudicationsSubStage,
  adversaryTrapsSubStage,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_MAX_MS,
} from "./workflow.ts";
import { skillDispatchSubStage } from "./workflow_dispatch_stages.ts";
import { applyVerdicts } from "./validate.ts";
import { SKILL_NAMES, configureResolvedSkills } from "./experts/registry.ts";
import { parseReviewOutput, isPermanent402 } from "./openrouter.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";
import { statusPostCall, recordingDeps, fakeOctokit, fakeCtx, fakeReview, testGapFinding, canon5Findings, canon5Telemetry, prNarrativeDeps, PRIOR_SUMMARY_OK, runFraming, FIX_STAGE, runNarrateFixture, ANCHOR_DIFF, DELETION_ONLY_DIFF, anchorBlock, reviewAfterNarrate, assertRowsJoinFindings, runNarrateStage } from "./workflow_test_helpers.ts";

// BOOP-293: the OpenRouter key arrives as a mounted file and
// nothing else. The receiver picks which file — the tenant's
// BYOK Secret or the platform one — and BOOP_OPENROUTER_API_KEY_PATH
// is the pointer. A BOOP_OPENROUTER_API_KEY env shortcut used to
// win over the file; it is gone, because a plaintext key in the
// Job spec is stored unencrypted in etcd.
//
// Setting it here is the point: the handshake must ignore it and
// read the mount, so a receiver that regressed to the env shape
// would fail loudly here rather than quietly use the platform key.

// --- QUB-130: placeholder narrate on 0 findings -----------------------
//
// The narrator can refuse to produce a review on small PRs
// when the multi-expert dispatch returns 0 findings AND the
// walkthrough is short (PR #180's bug report: 417-byte refusal
// with `summary empty` parse failure). The narrate sub-stage
// now bypasses the LLM and uses a deterministic placeholder
// when findings is empty. The placeholder produces a clean
// "no issues found" review that passes the parser's shape
// check and posts to the PR.

test("QUB-130: narrate uses placeholder when findings is empty and no override is provided", async () => {
  // The narrate sub-stage's fourth precedence is the
  // placeholder. When state.findings is empty AND no override
  // (runNarrator or narrate) is provided, the LLM is
  // bypassed and the placeholder review is used. The test
  // does NOT pass runNarrator or narrate overrides so
  // the placeholder path is the only one that can run.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
    },
    state,
  );
  // The placeholder was applied.
  assert.match(state.review.summary, /No blocking issues found/);
  // The review shape passes the parser's looksLikeReviewShape
  // gate (heading + ≥ 200 bytes + no refusal patterns).
  assert.match(state.review.summary, /## TL;DR/);
  assert.match(state.review.summary, /## Findings/);
  // The run took the fallback path here (the survey is not stubbed),
  // so the routing was guessed and the confidence is capped.
  assert.equal(state.review.confidence, "medium");
  assert.equal(state.review.inlineComments.length, 0);
  // The placeholder telemetry stamps stepCount: 0 so the
  // dashboard can distinguish a placeholder review from a
  // successful LLM review.
  assert.equal(state.review.telemetry.stepCount, 0);
  // The placeholder path was logged so operators can see
  // why the LLM was bypassed.
  const placeholderLog = deps.calls.log.find(
    (c) => c.stage === "narrate" && c.msg === "placeholder used (0 findings)",
  );
  assert.ok(placeholderLog, "expected a placeholder log entry");
  assert.equal(placeholderLog.extra.walkthrough_is_placeholder, true);
});

test("QUB-130: narrate uses placeholder even when walkthrough is real but findings is empty", async () => {
  // The walkthrough is real (a self-review LLM produced a
  // 10-sentence summary) but the experts found nothing to
  // flag. The placeholder is used regardless of the
  // walkthrough's substance — the LLM is bypassed when the
  // experts concluded nothing to flag.
  const deps = recordingDeps();
  const realWalkthrough =
    "This PR fixes an authentication bug in the OAuth callback handler. " +
    "It tightens the session validation to reject expired tokens earlier, " +
    "adds a unit test for the new validation path, and updates the changelog.";
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: realWalkthrough,
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      // Override generateWalkthrough so the walkthrough
      // sub-stage does not overwrite state.walkthrough with
      // the real-LLM placeholder. The workflow reads
      // overrides.generateWalkthrough directly (the
      // recordingDeps's generateWalkthrough is a no-op for
      // the workflow's read path).
      generateWalkthrough: async () => ({
        walkthrough: realWalkthrough,
        telemetry: null,
      }),
    },
    state,
  );
  assert.match(state.review.summary, /No blocking issues found/);
  // The walkthrough is real, so the placeholder log flags
  // this as a non-placeholder walkthrough (operators can
  // tell the difference between a healthy "no findings" run
  // and a walkthrough failure).
  const placeholderLog = deps.calls.log.find(
    (c) => c.stage === "narrate" && c.msg === "placeholder used (0 findings)",
  );
  assert.ok(placeholderLog);
  assert.equal(placeholderLog.extra.walkthrough_is_placeholder, false);
  assert.ok(placeholderLog.extra.walkthrough_chars > 200);
});

// --- BOOP-342: degraded routing is visible, empty dispatch is not a pass ---

test("BOOP-342: a fallback review states that the routing was guessed", async () => {
  // The plan could not be produced, so the review ran the tier
  // default panel. The run must say so: the posted summary carries
  // the fallback note, and the derived signal is "medium" rather than
  // the placeholder's "high".
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      // Stub the experts: the point here is the fallback, not a
      // real LLM dispatch.
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    },
    state,
  );
  assert.ok(state.planFallback, "the run recorded the fallback");
  assert.equal(state.classifierDegraded, true, "the routing was guessed");
  // A degraded routing is partial coverage, so the derived signal is
  // "medium" rather than the placeholder's "high".
  assert.equal(state.review.confidence, "medium");
});

test("BOOP-342: the degraded note names the lenses that contributed, not the ones that failed", async () => {
  // The degraded note lists the panel that ran. A failed attempt's
  // spend row is not a lens that ran: the session died before it
  // answered, and the failed lens is named through the failed-expert
  // gap instead. The note and its sibling coverage gap must agree.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  const telemetry = canon5Telemetry();
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => ({ type: "unknown", confidence: "low", degraded: true }),
      runExperts: async () => ({
        findings: [],
        lensTelemetry: [
          { ...telemetry[0]!, failed: true },
          telemetry[1]!,
          telemetry[2]!,
        ],
        failed: [{ name: telemetry[0]!.lens, err: new Error("boom") }],
      }),
    },
    state,
  );
  const gap = (state.coverageGaps || []).find((g) => String(g).includes("fallback expert panel"));
  assert.ok(gap, "the degraded note must be on the coverage gaps");
  assert.match(String(gap), /cross-module-coupling/);
  assert.doesNotMatch(
    String(gap),
    new RegExp(telemetry[0]!.lens),
    "a failed attempt's spend row is not a lens that ran",
  );
});

test("BOOP-342: an empty dispatch posts the partial-failure narrative, not a clean pass", async () => {
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      // No skill can be dispatched.
      pickExperts: () => [],
    },
    state,
  );
  // The dispatch stage recorded a synthetic failure so the
  // narrate placeholder takes the partial-failure variant.
  assert.ok(
    (state.failedExperts || []).length > 0,
    "expected a synthetic failed expert for the empty dispatch",
  );
  const placeholderLog = deps.calls.log.find(
    (c) => c.stage === "narrate" && c.msg === "placeholder used (0 findings)",
  );
  assert.ok(placeholderLog, "expected the placeholder log");
  assert.equal(placeholderLog.extra.placeholder_variant, "partial-failure");
  assert.equal(placeholderLog.extra.failed_experts > 0, true);
  // The partial-failure path is confidence low, never a pass.
  assert.equal(state.review.confidence, "low");
});

test("BOOP-167: an empty panel with no failed expert is never posted as the clean placeholder", async () => {
  // The panel dispatched nobody and nothing failed: the old placeholder
  // read that as "0 findings → approval" and posted the canned clean
  // summary at high confidence. The narrate stage is the last line of
  // defense, whatever path left the panel empty.
  const deps = recordingDeps();
  const state = {
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
    dispatchedExperts: [],
    failedExperts: [],
    lensTelemetry: [],
  };
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run({ ...fakeCtx } as never, deps as never, {} as never, state as never);
  assert.ok(
    (state.failedExperts || []).length > 0,
    "the empty panel is recorded as failed",
  );
  assert.doesNotMatch(state.review.summary, /No blocking issues found/);
  assert.match(state.review.summary, /not an approval/i);
  assert.equal(state.review.confidence, "low");
  const log = deps.calls.errlog.find(
    (c) => c.stage === "narrate" && /empty expert panel/.test(c.msg),
  );
  assert.ok(log, "the empty panel is logged where it is caught");
});

test("#1136: the mechanical gate degrades the review instead of approving it", async () => {
  // The BOOP-94 mechanical gate still skips the panel, but a
  // zero-expert run is not an approval: the dispatch records the reason
  // as a failure, the placeholder takes the partial-failure shape, and
  // the review reads low confidence with a body that says so.
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_BOT_BUMP: "1" },
    decide: async () => ({
      answers: { bot_bump: { type: "noul", noul: 0.95 } },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const state: State = {
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  let expertsRan = 0;
  await skillDispatchSubStage(
    {
      ...fakeCtx,
      scope: {
        range: "main...head",
        changedFiles: ["package-lock.json"],
        crossChecked: false,
      },
    } as never,
    deps as never,
    {
      pickExperts: () => ["regression-hunter"],
      runExperts: async () => {
        expertsRan += 1;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(expertsRan, 0, "the mechanical gate still skips the panel");
  assert.deepEqual(state.dispatchedExperts, []);
  assert.equal(state.failedExperts?.length, 1, "the zero-expert run is recorded as failed");
  assert.match(
    String((state.failedExperts![0]!.err as Error).message),
    /mechanical change; walkthrough-only review/,
    "the failure text carries the reason",
  );
  const decisionLog = deps.calls.log.find(
    (c) => c.stage === "dispatch" && /mechanical change/.test(c.msg),
  );
  assert.ok(decisionLog, "the dispatch log states the reason");

  // The author-facing placeholder: no clean approval, no high confidence.
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run({ ...fakeCtx } as never, deps as never, {} as never, state as never);
  assert.doesNotMatch(state.review.summary, /No blocking issues found/);
  assert.match(state.review.summary, /not an approval/i);
  assert.match(state.review.summary, /mechanical change; walkthrough-only review/);
  // The body names the gate, not a failed model, and gives no advice
  // that the gate would just reproduce on the next run.
  assert.match(state.review.summary, /mechanical gate/);
  assert.doesNotMatch(state.review.summary, /dispatched experts failed/i);
  assert.doesNotMatch(state.review.summary, /Re-trigger/i);
  assert.doesNotMatch(state.review.summary, /Pin a different expert model/i);
  assert.equal(state.review.confidence, "low");
});

test("BOOP-1671: a security-relevant file in a mechanical change still runs the security-capable lenses", async () => {
  // The BOOP-94 mechanical gate fires when isBotBump returns true.
  // BOOP-1671: when the diff touches a security-relevant path (auth,
  // credentials, crypto, etc.) the gate narrows the picked panel to the
  // catalog skills that declare `risk_tags: security`, instead of
  // skipping the panel entirely. No synthetic lens name is needed.
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_BOT_BUMP: "1" },
    decide: async () => ({
      answers: { bot_bump: { type: "noul", noul: 0.95 } },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const state: State = {
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
    // A stale value already on state must never replace the picked panel.
    dispatchedExperts: ["stale-lens"],
  };
  let expertsRan = 0;
  let ranLensNames: string[] = [];
  const panel = ["regression-hunter", "silent-fallbacks", "error-categorization"];
  await skillDispatchSubStage(
    {
      ...fakeCtx,
      scope: {
        range: "main...head",
        // Security-relevant file: the auth directory triggers the
        // security lens exception even though the change overall is
        // classified as mechanical.
        changedFiles: ["package-lock.json", "src/auth/session.ts"],
        crossChecked: false,
      },
    } as never,
    deps as never,
    {
      pickExperts: () => panel,
      runExperts: async (names: string[]) => {
        expertsRan += 1;
        ranLensNames = names;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.equal(expertsRan, 1, "the security-capable lenses must run, not be skipped");
  assert.deepEqual(
    ranLensNames,
    ["silent-fallbacks", "error-categorization"],
    "only the risk-tagged lenses run; untagged lenses are suppressed by the mechanical gate",
  );
  assert.deepEqual(
    state.dispatchedExperts,
    ["silent-fallbacks", "error-categorization"],
    "the dispatched panel is the narrowed security lens subset",
  );
  // A distinct reason shape: the suppressed panel is a coverage gap,
  // not a failed lens and not an empty-panel skip.
  assert.equal(state.failedExperts?.length, 1, "the mechanical gate still records partial coverage");
  const marker = state.failedExperts![0]!;
  assert.equal(marker.name, "(non-security lenses skipped by mechanical gate)");
  assert.match(
    String((marker.err as Error).message),
    /mechanical change; security lens only/,
    "the failure text distinguishes the partial mechanical skip",
  );
  assert.equal(
    (marker.err as { cause?: unknown }).cause,
    "mechanical-gate-partial",
    "the cause distinguishes a narrowed panel from an empty one",
  );

  // When the security-capable lenses report nothing, the placeholder
  // still describes the narrowed panel accurately, not a walkthrough-only
  // review or a failed expert.
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run({ ...fakeCtx } as never, deps as never, {} as never, state as never);
  assert.equal(state.review.confidence, "low");
  assert.match(state.review.summary, /not an approval/i);
  assert.match(state.review.summary, /mechanical gate narrowed the expert panel/i);
  assert.match(state.review.summary, /security-capable lenses/i);
  assert.doesNotMatch(state.review.summary, /expert panel did not run/i);
  assert.doesNotMatch(state.review.summary, /walkthrough alone/i);
  assert.doesNotMatch(state.review.summary, /dispatched experts failed/i);
  assert.doesNotMatch(state.review.summary, /Re-trigger/i);
  assert.doesNotMatch(state.review.summary, /Pin a different expert model/i);
});

test("BOOP-1671: the security-file check reads the full scope, past the fingerprint's 200-file cap", async () => {
  const deps = recordingDeps({
    env: { OPENROUTER_API_KEY: "test-key", BOOP_DECISION_BOT_BUMP: "1" },
    decide: async () => ({
      answers: { bot_bump: { type: "noul", noul: 0.95 } },
      model: "m",
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const state: State = {
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  const changedFiles = [
    ...Array.from({ length: 200 }, (_, i) => `generated/file-${i}.ts`),
    "src/auth/session.ts",
  ];
  let ranLensNames: string[] = [];
  await skillDispatchSubStage(
    {
      ...fakeCtx,
      scope: { range: "main...head", changedFiles, crossChecked: false },
    } as never,
    deps as never,
    {
      pickExperts: () => ["regression-hunter", "silent-fallbacks"],
      runExperts: async (names: string[]) => {
        ranLensNames = names;
        return { findings: [], lensTelemetry: [], failed: [] };
      },
    } as never,
    state,
  );
  assert.deepEqual(
    ranLensNames,
    ["silent-fallbacks"],
    "a risky path past the classifier's 200-name cap still keeps the security lens",
  );
});

test("QUB-130: overrides.runNarrator wins over the placeholder when findings is empty", async () => {
  // The lib-split hook (overrides.runNarrator) is the
  // highest precedence. A test or legacy caller that
  // injects a canned review still wins even when the
  // findings are empty — the placeholder is the fallback
  // for the production path, not a hard override.
  let skillCalled = false;
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      runNarrator: async () => {
        skillCalled = true;
        return fakeReview();
      },
    },
    state,
  );
  assert.equal(skillCalled, true, "overrides.runNarrator wins over the placeholder");
  assert.match(state.review.summary, /Looks good/);
});

test("QUB-130: overrides.narrate wins over the placeholder when findings is empty", async () => {
  // Precedence 2: overrides.narrate beats the placeholder.
  // A test that injects a real (or canned) narrator still
  // wins even when the findings are empty.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      narrate: async () => ({
        summary: "## TL;DR\nnarrate override",
        inlineComments: [],
        confidence: "medium",
        telemetry: null,
      }),
    },
    state,
  );
  assert.equal(state.review.summary, "## TL;DR\nnarrate override");
});

test("QUB-130: when findings is non-empty, the LLM is called (no placeholder)", async () => {
  // Placeholder is the fallback for the empty-findings case.
  // When the experts returned findings, the LLM is called
  // with the walkthrough + findings in the prompt. The
  // runNarrator hook is the test seam; the assertion
  // is that the hook was called.
  let skillCalled = false;
  const deps = recordingDeps();
  const realWalkthrough = "real walkthrough body";
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    walkthrough: realWalkthrough,
    findings: [
      {
        id: "f1",
        expert: "test-quality",
        severity: "info",
        title: "T",
        body: "b",
        path: "src/x.ts",
        line: 1,
      },
    ],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      // The narrate sub-stage reads runNarrator off
      // overrides, not off deps. The recordingDeps-level
      // override is the no-op for the sub-stage's read path.
      runNarrator: async () => {
        skillCalled = true;
        return fakeReview();
      },
      // Override generateWalkthrough so the walkthrough
      // sub-stage does not overwrite state.walkthrough.
      generateWalkthrough: async () => ({
        walkthrough: realWalkthrough,
        telemetry: null,
      }),
    },
    state,
  );
  assert.equal(skillCalled, true, "LLM is called when findings is non-empty");
  // The placeholder log was NOT emitted.
  const placeholderLog = deps.calls.log.find(
    (c) => c.stage === "narrate" && c.msg === "placeholder used (0 findings)",
  );
  assert.equal(placeholderLog, undefined);
});

test("Q3 2026: narrate synthesises a partial-failure review when defaultRunNarrator returns with parseError set (durable-review path)", async () => {
  // The boop-214-v2-9 incident: minimax/minimax-m3 emitted a
  // think-aloud sentence and stopped at step 2. The orchestrator
  // returned cleanly (code 0, killed=false) with a Review whose
  // parseError was set and summary was empty. Pre-fix, the
  // narrate stage assigned that empty Review to state.review,
  // the macro summaryGate rejected it, and the run aborted
  // before the inlines stage could post the 8 valid findings
  // to GitHub. Post-fix: the narrate stage detects the
  // parseError / empty-summary return and routes it into the
  // same buildNarratorFailureReview catch that handles thrown
  // SDK errors. The 8 findings ship to GitHub as inline
  // comments + a partial-failure summary body.
  //
  // The test exercises the production path: NO runNarrator
  // override, NO narrate override. The narrate stage falls
  // through to defaultRunNarrator, which reads
  // deps.callOpenRouter (stubbed here) and returns the parse-
  // failed Review.
  //
  // Bodies are ≥5 words so the kill-filter (apps/runner/src/lib/
  // kill_filter.ts) does not reject them on the
  // "body under 5 words" rule — the narrator must receive them
  // for buildNarratorFailureReview to project them into
  // inlineComments.
  const findings = [
    { id: "F-1", expert: "error-handling", severity: "follow-up", title: "BuildNarratorFailureReview posts raw SDK error", body: "Sanitize the error before it reaches the PR surface.", path: "apps/runner/src/lib/experts.ts", line: 779 },
    { id: "F-2", expert: "error-handling", severity: "follow-up", title: "Retry-loop backoff sleep is not abortable", body: "Race the sleep against the AbortSignal so the call fails promptly on timeout.", path: "apps/runner/src/lib/openrouter/sdk.ts", line: 195 },
    { id: "F-3", expert: "error-handling", severity: "follow-up", title: "classify.ts git diff calls have no timeout", body: "Add a bounded timeout consistent with the classifier's LLM call budget.", path: "apps/runner/src/lib/classify.ts", line: 232 },
    { id: "O-1", expert: "error-handling", severity: "optional", title: "lastErr in retry loop is assigned but never read", body: "Remove the dead variable so the surface stays clear about which error surfaces on retry exhaustion.", path: "apps/runner/src/lib/openrouter/sdk.ts", line: 186 },
  ];
  const parseFailedText =
    "I have enough context to write the review. Let me now look at a couple more critical pieces:";
  const deps = recordingDeps({
    // The narrate stage reads callOpenRouter off deps. Stub
    // it to return the 92-byte mid-thought output the real
    // M3 call produced.
    callOpenRouter: async () => ({
      text: parseFailedText,
      usage: { prompt_tokens: 22769, completion_tokens: 5760, cost: 0.0276 },
      model: "minimax/minimax-m3",
      stepCount: 2,
      durationMs: 0,
      reasoning: ["x".repeat(6000)],
    }),
  });
  const ctx = { ...fakeCtx, skipSkill: true, openrouterModel: "minimax/minimax-m3" };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    ctx,
    deps,
    {
      pickExperts: () => ["error-handling"],
      runExperts: async () => ({ findings, lensTelemetry: [], failed: [] }),
      // NO runNarrator override. NO narrate override.
      // The defaultRunNarrator path runs.
    },
    state,
  );
  // parseFailed must be false — the synthesis succeeded.
  assert.equal(state.parseFailed, undefined, "synthesised review must NOT set parseFailed");
  // state.review is the partial-failure Review, not the
  // empty Review the orchestrator returned.
  assert.ok(state.review, "state.review must be set after synthesis");
  assert.notEqual(state.review.summary, "", "summary must be non-empty after synthesis");
  assert.match(
    state.review.summary,
    /Narrator error|partial-failure|findings below are valid/i,
    "summary body must name the partial-failure mode",
  );
  // All 4 findings with path:line land as inline comments.
  assert.equal(state.review.inlineComments.length, 4);
  assert.equal(state.review.inlineComments[0].path, "apps/runner/src/lib/experts.ts");
  assert.equal(state.review.inlineComments[0].line, 779);
  // Confidence is low (QUB-1 contract for partial-failure).
  assert.equal(state.review.confidence, "low");
  // The synthesis path's errlog line was emitted.
  const synthLog = deps.calls.errlog.find(
    (c) => c.stage === "narrate" && c.msg === "narrator failed; synthesising partial-failure review",
  );
  assert.ok(synthLog, "expected the partial-failure synthesis errlog");
  // The errlog carries the synthesised error name so the
  // operator can grep for the new failure mode.
  assert.equal(synthLog.extra.errorName, "NarratorParseError");
  assert.match(synthLog.extra.error, /stdout=92 bytes|stdout=\d+ bytes/);
  // parseError carries the orchestrator's "narrator stopped mid-thought"
  // annotation, since the test input matches the low-stdout/high-reasoning
  // signature.
  assert.match(state.review.parseError || "", /narrator stopped mid-thought/);
});

test("Q3 2026: narrate's partial-failure synthesis projects findings with path:line into inline comments and surfaces orphans in the summary", async () => {
  // Mixed-shape findings: three with path:line (land as inline
  // comments) and one orphan (no path:line, lands in the
  // summary's "Findings without an inline anchor" section).
  // The kill-filter drops orphans before the narrator sees
  // them, so this test injects survivors with both shapes —
  // the orphan entry here uses a synthetic path:line of ""/0
  // that the kill-filter still passes through... actually
  // the kill-filter rejects missing path:line entries, so
  // the realistic contract is: every finding that reaches
  // buildNarratorFailureReview has a path:line, and
  // buildNarratorFailureReview projects them all into
  // inlineComments. This test pins THAT contract by
  // asserting all 4 findings with valid path:line land as
  // inline comments, regardless of expert or severity.
  const findings = [
    { id: "F-1", expert: "error-handling", severity: "follow-up", title: "BuildNarratorFailureReview posts raw SDK error", body: "Sanitize the error before it reaches the PR surface.", path: "apps/runner/src/lib/experts.ts", line: 779 },
    { id: "F-2", expert: "error-handling", severity: "follow-up", title: "Retry-loop backoff sleep is not abortable", body: "Race the sleep against the AbortSignal so the call fails promptly on timeout.", path: "apps/runner/src/lib/openrouter/sdk.ts", line: 195 },
    { id: "F-3", expert: "error-handling", severity: "follow-up", title: "classify.ts git diff calls have no timeout", body: "Add a bounded timeout consistent with the classifier's LLM call budget.", path: "apps/runner/src/lib/classify.ts", line: 232 },
    { id: "O-1", expert: "error-handling", severity: "optional", title: "lastErr in retry loop is assigned but never read", body: "Remove the dead variable so the surface stays clear about which error surfaces on retry exhaustion.", path: "apps/runner/src/lib/openrouter/sdk.ts", line: 186 },
  ];
  const deps = recordingDeps({
    callOpenRouter: async () => ({
      text: "I have enough context to write the review.",
      usage: { prompt_tokens: 100, completion_tokens: 1, cost: 0 },
      model: "minimax/minimax-m3",
      stepCount: 1,
      durationMs: 0,
    }),
  });
  const ctx = { ...fakeCtx, skipSkill: true, openrouterModel: "minimax/minimax-m3" };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    ctx,
    deps,
    {
      pickExperts: () => ["error-handling"],
      runExperts: async () => ({ findings, lensTelemetry: [], failed: [] }),
    },
    state,
  );
  assert.equal(state.parseFailed, undefined);
  // All 4 findings with valid path:line → inline comments.
  assert.equal(state.review.inlineComments.length, 4);
  // The summary body's findings table lists all 4 with
  // severity + location so a maintainer scanning the table
  // sees the same set the inlines stage posts.
  assert.match(state.review.summary, /apps\/runner\/src\/lib\/experts\.ts:779/);
  assert.match(state.review.summary, /apps\/runner\/src\/lib\/openrouter\/sdk\.ts:195/);
  assert.equal(state.review.confidence, "low");
});

test("narrator permanent 402 synthesizes a partial review carrying the findings (regression: reviewed-nothing)", async () => {
  // Regression: a permanent 402 (statusCode 402 + a body naming
  // openrouter_credits — the credits-exhausted shape
  // isPermanent402 classifies, distinct from a transient
  // in_flight_budget 402) used to rethrow out of the narrate
  // catch, discarding findings the experts already produced and
  // posting nothing. Now the call layer's first-attempt failure
  // converges on the same buildNarratorFailureReview synthesis
  // as every other narrator failure: findings ship as inlines,
  // the summary names the credit exhaustion and says it is not
  // an approval, confidence is low, and narrateFailed is set.
  // The full sub-workflow runs (not just the narrate stage) so a
  // downstream stage rethrowing the same 402 would fail here.
  const findings = [
    { id: "F-1", expert: "error-handling", severity: "follow-up", title: "Sanitize the SDK error text", body: "Sanitize the error before it reaches the PR surface.", path: "apps/runner/src/lib/experts.ts", line: 779 },
    { id: "F-2", expert: "error-handling", severity: "follow-up", title: "Abortable retry backoff", body: "Race the sleep against the AbortSignal so the call fails promptly on timeout.", path: "apps/runner/src/lib/openrouter/sdk.ts", line: 195 },
  ];
  const permanent402 = Object.assign(
    new Error(
      'OpenRouter completion failed (402): {"error":{"message":"insufficient credits","limit_source":"openrouter_credits"}}',
    ),
    {
      statusCode: 402,
      errorBody:
        '{"error":{"message":"insufficient credits","limit_source":"openrouter_credits"}}',
    },
  );
  assert.equal(isPermanent402(permanent402), true, "fixture must be the permanent-402 shape");
  const deps = recordingDeps({
    callOpenRouter: async () => {
      throw permanent402;
    },
  });
  const ctx = { ...fakeCtx, skipSkill: true, openrouterModel: "minimax/minimax-m3" };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    ctx,
    deps,
    {
      pickExperts: () => ["error-handling"],
      runExperts: async () => ({ findings, lensTelemetry: [], failed: [] }),
      // The walkthrough already succeeded in the scenario this
      // pins (credits ran out mid-run, at the narrator): stub it
      // so the throwing callOpenRouter is first consumed by the
      // narrator, not by the walkthrough's own fail-fast guard.
      generateWalkthrough: async () => ({
        walkthrough: "real walkthrough body",
        telemetry: null,
      }),
      // NO runNarrator override: the real narrator path runs.
    },
    state,
  );
  assert.equal(state.parseFailed, undefined, "synthesized review must NOT set parseFailed");
  assert.ok(state.review, "state.review must be set after synthesis on a permanent 402");
  assert.equal(state.review.inlineComments.length, 2, "both findings carry into inline comments");
  assert.match(state.review.summary, /not an approval/i);
  assert.match(state.review.summary, /openrouter_credits|insufficient credits/);
  assert.equal(state.review.confidence, "low");
  assert.equal(state.narrateFailed, true);
  const synthLog = deps.calls.errlog.find(
    (c) => c.stage === "narrate" && /permanent 402/.test(c.msg),
  );
  assert.ok(synthLog, "expected the permanent-402 synthesis errlog");
  assert.equal(synthLog.extra.permanent402, true);
  assert.equal(synthLog.extra.findingCount, 2);
});

test("Q3 2026: narrate's existing override path is unchanged when runNarrator is provided (parse-failure stays parse-failure)", async () => {
  // The new parse-failure guard fires only on the
  // defaultRunNarrator path. Tests / future narrators
  // that inject overrides.runNarrator get the existing
  // behavior: the override's parseError / empty summary is
  // returned verbatim, the macro summaryGate rejects it,
  // and the run fails. This pins that contract — a future
  // refactor that accidentally runs the synthesis on
  // overridden Reviews would silently change the contract.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      pickExperts: () => ["x"],
      runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
      runNarrator: async () => ({
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: "no structured block",
      }),
    },
    state,
  );
  // The override is taken at face value — no synthesis.
  assert.equal(state.review.summary, "");
  assert.equal(state.review.parseError, "no structured block");
});

// --- STE lint sub-stages (mechanical + polisher) ----------------------
//
// The mechanical stage runs lintReview against the narrator's
// review and records state.steDriftReport + state.steDriftCount.
// The polisher stage drives the dedicated agent in an adaptive
// loop. Both stages are silent on the status thread (QUB-93)
// and resume-safe (QUB-92 — already covered by the existing
// onPass machinery; this section pins the stage-specific
// behavior).

test("ste-lint-mechanical sub-stage records the lint report + drift count", async () => {
  const ctx = {
    ...fakeCtx,
    steLintEnabled: true,
    steMaxDrift: 0,
    steMaxIterations: 3,
  };
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    review: {
      // A review that fails the STE rules: 1 contraction,
      // 1 semicolon (from TL;DR heading — the lint flags
      // headings as part of the text), 1 marketing adj.
      summary:
        "## TL;DR\n\n" +
        "This is a seamless fix. It's a small change.\n\n" +
        "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n",
      inlineComments: [{ path: "src/foo.ts", line: 1, body: "Don't do this." }],
      confidence: "high",
      parseError: null,
    },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, {
    narrate: async () => state.review,
  }, state);
  // Both new sub-stages passed in order.
  assert.ok(state.sub.sniff.includes("ste-lint-mechanical"));
  assert.ok(state.sub.sniff.includes("ste-lint-polisher"));
  // The mechanical stage recorded the report + count.
  assert.ok(Array.isArray(state.steDriftReport));
  assert.equal(typeof state.steDriftCount, "number");
  assert.ok(state.steDriftCount > 0, "expected drift count > 0 on the dirty review");
});

test("ste-lint-polisher sub-stage uses overrides.runSteLint when provided", async () => {
  const ctx = {
    ...fakeCtx,
    steLintEnabled: true,
    steMaxDrift: 0,
    steMaxIterations: 3,
  };
  let runSteLintCalled = false;
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    review: {
      summary:
        "## Summary\n\nThe runner parses output and lints prose.\n\n" +
        "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n",
      inlineComments: [],
      confidence: "high",
      parseError: null,
    },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, {
    narrate: async () => state.review,
    runSteLint: async (review) => {
      runSteLintCalled = true;
      return {
        review,
        iterations: 0,
        finalDrift: 0,
        telemetry: [],
      };
    },
  }, state);
  assert.equal(runSteLintCalled, true, "overrides.runSteLint must be wired into the polisher stage");
});

test("ste-lint-polisher sub-stage passes silently when ctx.steLintEnabled is false (no run failure)", async () => {
  // Disabling the polisher with BOOP_STE_LINT_ENABLED=0 is a
  // no-op, NOT a failure. The gate returns ok:true so the
  // stage runs, the run function short-circuits inside
  // runSteLint (iterations=0, drift unchanged), and the
  // stage records as "passed" in state.sub. An earlier
  // version of the gate returned ok:false on disabled,
  // which routed through onGateFailure and marked the
  // whole run as failed — the wrong contract for "skip
  // this stage silently."
  const ctx = {
    ...fakeCtx,
    steLintEnabled: false,
    steMaxDrift: 0,
    steMaxIterations: 3,
  };
  let runSteLintCalled = false;
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    review: {
      summary:
        "## Summary\n\nThe runner parses output and lints prose.\n\n" +
        "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n",
      inlineComments: [],
      confidence: "high",
      parseError: null,
    },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, {
    narrate: async () => state.review,
    runSteLint: async (review) => {
      runSteLintCalled = true;
      // Simulate the production default: when disabled, the
      // real runSteLint returns iterations=0 and leaves the
      // review unchanged.
      return { review, iterations: 0, finalDrift: 0, telemetry: [] };
    },
  }, state);
  // The disabled path MUST call runSteLint so the stage
  // records as "passed" and the run doesn't fail.
  assert.equal(runSteLintCalled, true, "runSteLint must be called when polisher is disabled");
  // The whole run must not be marked as failed. The initial
  // state doesn't set parseFailed, so an unset value
  // counts as "no failure" — assert either explicitly
  // false or undefined.
  assert.notEqual(state.parseFailed, true, "disabled polisher must not fail the run");
  assert.equal(state.failureReason, undefined);
  // The stage records as passed so resume (QUB-92) skips it.
  assert.ok(
    state.sub.sniff.includes("ste-lint-polisher"),
    "ste-lint-polisher must record as passed even when disabled",
  );
});

test("ste-lint-mechanical sub-stage records zero drift on a clean review", async () => {
  const ctx = {
    ...fakeCtx,
    steLintEnabled: true,
    steMaxDrift: 0,
    steMaxIterations: 3,
  };
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    providerApiKey: "fake",
    review: {
      summary:
        "## Summary\n\nThe runner parses output and lints prose.\n\n" +
        "## Findings\n\n| ID | Tier | File | Summary |\n|----|------|------|---------|\n",
      inlineComments: [{ path: "src/foo.ts", line: 1, body: "A short note." }],
      confidence: "high",
      parseError: null,
    },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, ctx, deps, {
    narrate: async () => state.review,
  }, state);
  assert.equal(state.steDriftCount, 0, "clean review must produce zero drift");
  // The polisher loop was still called but returned 0
  // iterations (drift already under threshold).
  assert.equal(state.stePolisherIterations, 0);
});

// --- BOOP-80: TL;DR severity claims mirror into coverage gaps ------------

test("BOOP-80: an unresolvable TL;DR claim is a coverage gap and a run-log line", async () => {
  const { narrateSubStage } = await import("./workflow_narrate_stages.ts");
  const deps = recordingDeps();
  const findings: Finding[] = [
    {
      id: "supersede-1",
      expert: "correctness",
      severity: "blocking",
      title: "Compile supersede drops the earlier declaration",
      body: "The earlier declaration is dropped.",
      path: "internal/compile/compile.go",
      line: 88,
    },
  ];
  const block = [
    "=== SUMMARY ===",
    "## TL;DR",
    "",
    "Two blocking bugs remain: B9 in `src/missing.ts:44`, and the compile supersede at " +
      "`internal/compile/compile.go:88` is the one the ledger records. This sentence exists " +
      "to clear the parser's two-hundred-byte shape floor for the review body.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "=== INLINE COMMENTS ===",
    "",
    "=== CONFIDENCE ===",
    "medium",
    "=== END ===",
  ].join("\n");
  const state: Record<string, unknown> = {
    providerApiKey: "fake",
    walkthrough: "(test fixture walkthrough)",
    findings,
  };
  await narrateSubStage(
    { ...fakeCtx } as never,
    deps as never,
    { runNarrator: async () => parseReviewOutput(block) } as never,
    state as never,
  );
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /^One blocking bug remain/m);
  assert.equal(state.severityClaimDegraded, true);
  assert.match((state.coverageGaps as string[]).join("\n"), /B9/);
  assert.ok(
    deps.calls.log.some(
      (call: { stage: string; msg: string }) =>
        call.stage === "narrate" &&
        call.msg === "summary severity claim mismatch",
    ),
  );
});

test("BOOP-80: an appended canonical row records its anchor for the placement check", async () => {
  const { narrateSubStage } = await import("./workflow_narrate_stages.ts");
  const deps = recordingDeps();
  const findings: Finding[] = [
    {
      id: "supersede-1",
      expert: "correctness",
      severity: "blocking",
      title: "Compile supersede drops the earlier declaration",
      body: "The earlier declaration is dropped.",
      path: "internal/compile/compile.go",
      line: 88,
    },
  ];
  const block = [
    "=== SUMMARY ===",
    "## TL;DR",
    "",
    "The blocking bug is the compile supersede at `internal/compile/compile.go:88`. " +
      "This sentence exists to clear the parser's two-hundred-byte shape floor for the " +
      "review body, nothing more.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "",
    "=== INLINE COMMENTS ===",
    "",
    "=== CONFIDENCE ===",
    "low",
    "=== END ===",
  ].join("\n");
  const state: Record<string, unknown> = {
    providerApiKey: "fake",
    walkthrough: "(test fixture walkthrough)",
    findings,
  };
  await narrateSubStage(
    { ...fakeCtx } as never,
    deps as never,
    { runNarrator: async () => parseReviewOutput(block) } as never,
    state as never,
  );
  const review = reviewAfterNarrate(state);
  assert.match(
    review.summary,
    /\| B1 \| 🔴 Blocking \| `internal\/compile\/compile\.go:88` \|/,
  );
  assert.deepEqual(state.severityClaimRows, [
    { path: "internal/compile/compile.go", line: 88 },
  ]);
});

// --- BOOP-80: TL;DR severity claims fail loud through the narrate stage ---

test("BOOP-80: an unresolvable TL;DR blocking claim becomes a coverage gap and a degraded mark", async () => {
  const block = [
    "=== SUMMARY ===",
    "## TL;DR",
    "",
    "Two blocking bugs remain: B9 in `src/missing.ts:44` and the compile " +
      "supersede at `internal/compile/compile.go:88`.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
    "## Inline comments",
    "",
    "B1 is the one to look at first.",
    "",
    "=== INLINE COMMENTS ===",
    "",
    "=== CONFIDENCE ===",
    "medium",
    "=== END ===",
  ].join("\n");
  const findings: Finding[] = [
    {
      id: "supersede-1",
      expert: "stub-expert",
      severity: "blocking",
      title: "Compile supersede drops the earlier declaration",
      body: "The earlier declaration is dropped.",
      path: "internal/compile/compile.go",
      line: 88,
    },
  ];
  const state = await runNarrateStage(block, findings, { ...fakeCtx });
  const review = reviewAfterNarrate(state);
  assert.match(review.summary, /^One blocking bug remain/m);
  const gaps = ((state.coverageGaps as string[]) || []).join("\n");
  assert.match(gaps, /B9/);
  assert.match(gaps, /src\/missing\.ts:44/);
  assert.equal(state.severityClaimDegraded, true);
  // A represented finding is not appended twice.
  assert.equal(state.severityClaimRows, undefined);
});
