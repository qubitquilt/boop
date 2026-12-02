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

// --- checklistUpdatesForStage (status-comment checklist) ----------------

// Table-driven: every stage → checklist-row mapping, including
// the dispatch bucket decision (done / skipped-no-expert /
// skipped-expert-failed), the prior-findings triage detail, and
// the kill-filter + inlines counts. runStages tests fire this
// incidentally; these tests pin the mapping itself.
test("checklistUpdatesForStage: stage → row mapping table", () => {
  const rowsFor = (stageId, ctx, state) =>
    checklistUpdatesForStage(ctx || fakeCtx, state || {}, stageId);

  const cases = [
    {
      name: "fetch completes prepare with the commit detail",
      stageId: "fetch",
      state: {},
      expected: { prepare: { state: "done", detail: "commit 0123456" } },
    },
    {
      name: "walkthrough completes context",
      stageId: "walkthrough",
      state: {},
      expected: { context: { state: "done" } },
    },
    {
      name: "walkthrough carries the selection detail",
      stageId: "walkthrough",
      state: {
        selection: {
          reviewedPaths: ["a.ts", "b.ts"],
          decisions: [{}, {}, {}, {}, {}],
        },
      },
      expected: {
        context: { state: "done", detail: "reviewing 2 of 5 changed files" },
      },
    },
    {
      name: "classify completes the classify row with the classification detail",
      stageId: "classify",
      state: { classification: { type: "feature", confidence: "high" } },
      expected: {
        classify: { state: "done", detail: "feature (high confidence)" },
      },
    },
    {
      name: "classify without a classification still completes the row",
      stageId: "classify",
      state: {},
      expected: { classify: { state: "done" } },
    },
    {
      name: "kill-filter completes verify with kept/rejected counts",
      stageId: "kill-filter",
      state: { findings: [ {}, {} ], rejectedFindings: [ {} ] },
      expected: { verify: { state: "done", detail: "2 findings kept, 1 rejected" } },
    },
    {
      // The static-analysis pass runs before kill-filter, so this is
      // the first verify-row refresh that includes its findings.
      name: "static-analysis refreshes the verify counts",
      stageId: "static-analysis",
      state: { findings: [ {}, {} ], rejectedFindings: [] },
      expected: { verify: { state: "done", detail: "2 findings kept, 0 rejected" } },
    },
    {
      name: "singular finding wording",
      stageId: "kill-filter",
      state: { findings: [ {} ], rejectedFindings: [] },
      expected: { verify: { state: "done", detail: "1 finding kept, 0 rejected" } },
    },
    {
      name: "meta-review refreshes the verify counts (it can drop findings)",
      stageId: "meta-review",
      state: { findings: [ {} ], rejectedFindings: [ {}, {} ] },
      expected: { verify: { state: "done", detail: "1 finding kept, 2 rejected" } },
    },
    {
      name: "adversary refreshes the verify counts",
      stageId: "adversary",
      state: { findings: [], rejectedFindings: [ {} ] },
      expected: { verify: { state: "done", detail: "0 findings kept, 1 rejected" } },
    },
    {
      name: "adversary-traps refreshes the verify counts (it can add findings)",
      stageId: "adversary-traps",
      state: { findings: [ {} ], rejectedFindings: [] },
      expected: { verify: { state: "done", detail: "1 finding kept, 0 rejected" } },
    },
    {
      name: "prior-findings on a first review",
      stageId: "prior-findings",
      ctxOverride: { ...fakeCtx, reviewNumber: 1 },
      state: {},
      expected: { prior: { state: "done", detail: "none (first review)" } },
    },
    {
      name: "prior-findings triage renders on a seeded local first review",
      // A local run (reviewNumber=1) seeds prior findings from
      // the BOOP_HOME index; the checklist row must agree with
      // the triage block the same run injects into the comment —
      // "none (first review)" while a block posts is the
      // recorded-state contradiction F2 flags.
      stageId: "prior-findings",
      ctxOverride: { ...fakeCtx, reviewNumber: 1 },
      state: {
        priorFindingsSummary: { total: 3, fixed: 2, stillOpen: 1, notVerifiable: 0 },
      },
      expected: { prior: { state: "done", detail: "3 prior — 2 fixed, 1 still open" } },
    },
    {
      name: "prior-findings with no prior findings on a re-review",
      stageId: "prior-findings",
      ctxOverride: { ...fakeCtx, reviewNumber: 2 },
      state: {},
      expected: { prior: { state: "done", detail: "none found" } },
    },
    {
      name: "prior-findings triage includes not-verifiable when nonzero",
      stageId: "prior-findings",
      ctxOverride: { ...fakeCtx, reviewNumber: 2 },
      state: {
        priorFindingsSummary: { total: 5, fixed: 2, stillOpen: 2, notVerifiable: 1 },
      },
      expected: {
        prior: {
          state: "done",
          detail: "5 prior — 2 fixed, 2 still open, 1 not verifiable",
        },
      },
    },
    {
      name: "prior-findings triage omits not-verifiable when zero",
      stageId: "prior-findings",
      ctxOverride: { ...fakeCtx, reviewNumber: 2 },
      state: {
        priorFindingsSummary: { total: 3, fixed: 3, stillOpen: 0, notVerifiable: 0 },
      },
      expected: { prior: { state: "done", detail: "3 prior — 3 fixed, 0 still open" } },
    },
    {
      name: "narrate starts the write row",
      stageId: "narrate",
      state: {},
      expected: { write: { state: "in_progress" } },
    },
    {
      name: "ste-lint-mechanical completes the write row with the confidence",
      stageId: "ste-lint-mechanical",
      state: { review: { confidence: "medium" } },
      expected: { write: { state: "done", detail: "medium confidence" } },
    },
    {
      name: "ste-lint-polisher keeps the write row done",
      stageId: "ste-lint-polisher",
      state: { review: { confidence: "low" } },
      expected: { write: { state: "done", detail: "low confidence" } },
    },
    {
      name: "cleanup without a result is a stated skip on a first review",
      stageId: "cleanup",
      ctxOverride: { ...fakeCtx, reviewNumber: 1 },
      state: {},
      expected: { retire: { state: "skipped", detail: "first review" } },
    },
    {
      name: "cleanup with a result names the counts",
      stageId: "cleanup",
      ctxOverride: { ...fakeCtx, reviewNumber: 2 },
      state: { cleanup: { resolved: 2, minimized: 3, errors: 0 } },
      expected: { retire: { state: "done", detail: "2 resolved, 3 minimized" } },
    },
    {
      name: "fix without a report is a stated skip",
      stageId: "fix",
      state: {},
      expected: { fix: { state: "skipped", detail: "not enabled" } },
    },
    {
      name: "fix with a report names what shipped",
      stageId: "fix",
      state: {
        autofixReport: {
          ran: true,
          fixed: [{}],
          skipped: [],
          iterations: 1,
          testFailed: false,
          verified: true,
          testCommand: null,
          bounds: null,
          pushed: true,
        },
      },
      expected: { fix: { state: "done", detail: "1 fixed, pushed" } },
    },
    {
      name: "summary stage completes the summary row",
      stageId: "summary",
      state: {},
      expected: { summary: { state: "done" } },
    },
  ];
  for (const c of cases) {
    const got = rowsFor(c.stageId, c.ctxOverride, c.state);
    assert.deepEqual(got, c.expected, `case: ${c.name}`);
  }
});

test("checklistStartUpdatesForStage: stage start puts the row in motion", () => {
  const cases = [
    { stageId: "handshake", expected: { prepare: { state: "in_progress" } } },
    { stageId: "scope", expected: { context: { state: "in_progress" } } },
    { stageId: "classify", expected: { classify: { state: "in_progress" } } },
    { stageId: "dispatch", expected: { lenses: { state: "in_progress" } } },
    { stageId: "gather", expected: { verify: { state: "in_progress" } } },
    { stageId: "prior-findings", expected: { prior: { state: "in_progress" } } },
    { stageId: "narrate", expected: { write: { state: "in_progress" } } },
    { stageId: "cleanup", expected: { retire: { state: "in_progress" } } },
    { stageId: "summary", expected: { summary: { state: "in_progress" } } },
    { stageId: "inlines", expected: { inlines: { state: "in_progress" } } },
    { stageId: "fix", expected: { fix: { state: "in_progress" } } },
    { stageId: "meta-review", expected: {} },
  ];
  for (const c of cases) {
    assert.deepEqual(
      checklistStartUpdatesForStage({}, c.stageId),
      c.expected,
      `case: ${c.stageId}`,
    );
  }
});

test("checklistUpdatesForStage: dispatch names the lenses that ran", () => {
  // Lenses that ran → done with the names; a failed expert is a
  // stated count, not a hidden failure.
  const bothRan = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [
      { lens: "cross-module-coupling" },
      { lens: "naming-clarity" },
      { lens: "assertion-intent" },
    ],
    findings: [
      { expert: "cross-module-coupling" },
      { expert: "naming-clarity" },
      { expert: "assertion-intent" },
    ],
    failedExperts: [],
  }, "dispatch");
  assert.deepEqual(bothRan.lenses, {
    state: "done",
    detail: "cross-module-coupling, naming-clarity, assertion-intent",
  });

  // A lens that completed and returned nothing is named, not
  // silently folded into the panel list: silence would read the
  // same as a contribution.
  const silent = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [
      { lens: "cross-module-coupling" },
      { lens: "naming-clarity" },
    ],
    findings: [{ expert: "cross-module-coupling" }],
    failedExperts: [],
  }, "dispatch");
  assert.deepEqual(silent.lenses, {
    state: "done",
    detail: "cross-module-coupling, naming-clarity · naming-clarity returned no findings",
  });

  // No skill dispatched at all → a stated skip.
  const noneRan = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [],
    failedExperts: [],
  }, "dispatch");
  assert.deepEqual(noneRan.lenses, { state: "skipped", detail: "no expert dispatched" });

  // Every dispatched expert failed → a stated skip with the reason.
  const allFailed = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [],
    failedExperts: [{ name: "naming-clarity", err: new Error("boom") }],
  }, "dispatch");
  assert.deepEqual(allFailed.lenses, { state: "skipped", detail: "every expert failed" });

  // A failed expert alongside successes names both facts.
  const partial = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [{ lens: "cross-module-coupling" }, { lens: "assertion-intent" }],
    findings: [
      { expert: "cross-module-coupling" },
      { expert: "assertion-intent" },
    ],
    failedExperts: [{ name: "silent-fallbacks", err: new Error("boom") }],
  }, "dispatch");
  assert.deepEqual(partial.lenses, {
    state: "done",
    detail: "cross-module-coupling, assertion-intent · 1 failed",
  });

  // A failed expert's spend row (marked failed) is not a lens that
  // ran: it stays out of the names and rides the failed count.
  const failedRow = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [
      { lens: "cross-module-coupling", failed: true },
      { lens: "assertion-intent" },
    ],
    findings: [{ expert: "assertion-intent" }],
    failedExperts: [{ name: "cross-module-coupling", err: new Error("boom") }],
  }, "dispatch");
  assert.deepEqual(failedRow.lenses, {
    state: "done",
    detail: "assertion-intent · 1 failed",
  });

  // A lens that failed one attempt and ran another contributed: the
  // merged row is not marked failed, so the lens stays on the list
  // even though the failed count still names the failed attempt.
  // The rule is the row's mark, the same one the summary artifact's
  // run list uses.
  const recovered = checklistUpdatesForStage(fakeCtx, {
    lensTelemetry: [
      { lens: "cross-module-coupling" },
      { lens: "assertion-intent" },
    ],
    findings: [{ expert: "cross-module-coupling" }, { expert: "assertion-intent" }],
    failedExperts: [{ name: "cross-module-coupling", err: new Error("boom") }],
  }, "dispatch");
  assert.deepEqual(recovered.lenses, {
    state: "done",
    detail: "cross-module-coupling, assertion-intent · 1 failed",
  });
});

test("checklistUpdatesForStage: inlines row renders landed counts, not attempted", () => {
  // All posted: simple detail.
  const allPosted = checklistUpdatesForStage(fakeCtx, {
    inlinePostCounts: { posted: 3, skipped: 0, attempted: 3 },
    review: { inlineComments: [{}, {}, {}] },
  }, "inlines");
  assert.deepEqual(allPosted.inlines, { state: "done", detail: "3 posted" });

  // Duplicates skipped: N/M form.
  const someSkipped = checklistUpdatesForStage(fakeCtx, {
    inlinePostCounts: { posted: 2, skipped: 1, attempted: 3 },
    review: { inlineComments: [{}, {}, {}] },
  }, "inlines");
  assert.deepEqual(someSkipped.inlines, {
    state: "done",
    detail: "2/3 posted, 1 skipped",
  });

  // No comments at all.
  const none = checklistUpdatesForStage(fakeCtx, {
    inlinePostCounts: { posted: 0, skipped: 0, attempted: 0 },
    review: { inlineComments: [] },
  }, "inlines");
  assert.deepEqual(none.inlines, { state: "done", detail: "none" });

  // Fallback when the inlines stage never recorded counts
  // (older resume paths): attempted count from the review.
  const fallback = checklistUpdatesForStage(fakeCtx, {
    review: { inlineComments: [{}, {}] },
  }, "inlines");
  assert.deepEqual(fallback.inlines, { state: "done", detail: "2 posted" });
});

test("checklistUpdatesForStage: inlines row surfaces unanchored findings (BOOP-438)", () => {
  // The narrate stage stripped two unanchorable comments before the
  // inlines stage, so they are not in `attempted`. The row must still
  // tell the author they moved to summary prose.
  const out = checklistUpdatesForStage(fakeCtx, {
    inlinePostCounts: { posted: 1, skipped: 0, attempted: 1 },
    unanchoredInlineCount: 2,
    review: { inlineComments: [{}] },
  }, "inlines");
  assert.deepEqual(out.inlines, {
    state: "done",
    detail: "1 posted, 2 unanchored (in summary)",
  });

  // Nothing posted, all unanchored.
  const allUnanchored = checklistUpdatesForStage(fakeCtx, {
    inlinePostCounts: { posted: 0, skipped: 0, attempted: 0 },
    unanchoredInlineCount: 3,
    review: { inlineComments: [] },
  }, "inlines");
  assert.deepEqual(allUnanchored.inlines, {
    state: "done",
    detail: "3 unanchored (in summary)",
  });
});

// --- classify ranked list → dispatch passthrough (challenge/refine loop) --

test("classify's ranked expert list reaches runExperts as shared.ranked", async () => {
  // The classifier emits { type, confidence, ranked }; the
  // dispatch stage must hand that list to every expert as
  // ExpertShared.ranked (prompt emphasis only). A dropped
  // ranked list silently flattens the review's attention
  // split.
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({
      type: "bug-fix",
      confidence: "high",
      ranked: ["regression-hunter", "readability"],
    }),
    pickExperts: () => ["regression-hunter"],
    runExperts: async (_names, _ctx, _d, shared) => {
      sequenceRanked.push(shared?.ranked);
      return { findings: [], lensTelemetry: [], failed: [] };
    },
  };
  const sequenceRanked = [];
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, {
    providerApiKey: "fake",
  });
  assert.deepEqual(sequenceRanked[0], ["regression-hunter", "readability"]);
});

test("meta-review challenge pass rejects a validator-rejected finding before narrate", async () => {
  // The challenge pass sits between gather and narrate. A
  // finding the validator rejects must never reach the
  // narrator; it lands in state.rejectedFindings instead.
  const deps = recordingDeps();
  const narratedFindings = [];
  const overrides = {
    generateWalkthrough: async () => ({ walkthrough: "wt", telemetry: null }),
    classify: async () => ({ type: "bug-fix", confidence: "high" }),
    pickExperts: () => ["regression-hunter"],
    runExperts: async () => ({
      findings: [
        {
          id: "real-1",
          expert: "regression-hunter",
          severity: "follow-up",
          title: "Real finding",
          body: "This is a genuine regression risk worth a follow-up.",
          path: "src/store.ts",
          line: 10,
        },
        {
          id: "bogus-1",
          expert: "regression-hunter",
          severity: "blocking",
          title: "Bogus finding",
          body: "This one the validator will reject as a hallucination.",
          path: "src/store.ts",
          line: 20,
        },
      ],
      lensTelemetry: [],
      failed: [],
    }),
    gather: (f) => f,
    validateFindings: async (findings) =>
      findings.map((f) =>
        f.id === "bogus-1"
          ? { id: f.id, verdict: "rejected", reason: "hallucination" }
          : { id: f.id, verdict: "confirmed" },
      ),
    narrate: async (findings) => {
      narratedFindings.push(...findings);
      return { summary: "s", inlineComments: [], confidence: "medium", telemetry: null };
    },
  };
  const state = { providerApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  assert.deepEqual(
    narratedFindings.map((f) => f.id),
    ["real-1"],
  );
  assert.equal(state.rejectedFindings?.length, 1);
  assert.match(state.rejectedFindings?.[0]?.rejected_reason ?? "", /hallucination/);
});

test("degraded classifier adds a coverage gap and caps confidence at medium", async () => {
  // The 2026-09-08 local run: classify aborted → unknown
  // fallback → the panel collapsed to the two cheapest lenses
  // → the narrator still posted confidence "high". The narrate
  // stage must (a) tell the author the deep lens never ran and
  // (b) demote a high confidence rating to medium so a
  // degraded-coverage review never reads as an approval.
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({
      type: "unknown",
      confidence: "low",
      degraded: true,
    }),
    pickExperts: () => ["readability"],
    runExperts: async () => ({
      findings: [
        {
          id: "r-1",
          expert: "readability",
          severity: "info",
          title: "Naming nit",
          body: "This name could be clearer for the next reader.",
          path: "src/a.ts",
          line: 1,
        },
      ],
      lensTelemetry: [{ lens: "readability", model: "m", provider: "p", inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, stepCount: 1 }],
      failed: [],
    }),
    gather: (f) => f,
    narrate: async () => ({
      summary: "s",
      inlineComments: [],
      confidence: "high",
      telemetry: null,
    }),
  };
  const state = { providerApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  assert.equal(state.classifierDegraded, true, "classify fallback must set the degraded flag");
  assert.equal(
    state.review.confidence,
    "medium",
    "high confidence must be capped to medium on a degraded classifier",
  );
  const gap = (state.coverageGaps || []).find((g) => String(g).includes("fallback expert panel"));
  assert.ok(gap, "coverage gap naming the fallback panel must reach the narrator");
  assert.match(String(gap), /readability/);
});

test("a healthy classification does not cap confidence", async () => {
  const deps = recordingDeps();
  const overrides = {
    classify: async () => ({ type: "bug-fix", confidence: "high" }),
    pickExperts: () => ["regression-hunter"],
    runExperts: async () => ({ findings: [], lensTelemetry: [], failed: [] }),
    gather: (f) => f,
    narrate: async () => ({
      summary: "s",
      inlineComments: [],
      confidence: "high",
      telemetry: null,
    }),
  };
  const state = { providerApiKey: "fake" };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  assert.equal(state.classifierDegraded, false);
  assert.equal(state.review.confidence, "high");
});

// --- prior-findings local seeding (2026-09-16 retro, action item 1) -----
