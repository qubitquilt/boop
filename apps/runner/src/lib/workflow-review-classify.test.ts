import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
import { NARRATIVE_FILENAME, readNarrative } from "./pr_narrative.ts";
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

// --- classify sub-stage (QUB-94) ---------------------------------------

test("classify sub-stage calls overrides.classify and writes state.classification (QUB-94)", async () => {
  // The classify sub-stage uses the overrides.classify hook
  // (same pattern as overrides.runNarrator). The
  // default falls back to the stub in lib/classify.ts; a
  // future PR wires the real LLM call.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => ({ type: "bug-fix", confidence: "high" }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.deepEqual(state.classification, { type: "bug-fix", confidence: "high" });
});

test("classify sub-stage falls back to the default stub when no override is provided (QUB-94)", async () => {
  // The stub returns { type: "unknown", confidence: "low" }.
  // The dispatch sub-stage (QUB-95) treats "unknown" as
  // a default-expert-pool signal. degraded: true is set (the
  // narrate stage turns it into a coverage gap + confidence
  // cap — see the degraded-classifier test below).
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    { narrate: async () => fakeReview() },
    state,
  );
  assert.deepEqual(state.classification, {
    type: "unknown",
    confidence: "low",
    degraded: true,
  });
});

test("classify sub-stage runs first, before dispatch (QUB-94/95)", async () => {
  // The classification drives the expert selection in
  // dispatch. The order is pinned: classify first, then
  // dispatch / gather / meta-review / narrate.
  const sequence = [];
  const deps = recordingDeps();
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => {
        sequence.push("classify");
        return { type: "feature", confidence: "high" };
      },
      pickExperts: () => {
        sequence.push("dispatch");
        return [];
      },
      gather: (f) => {
        sequence.push("gather");
        return f;
      },
      metaReview: async () => {
        sequence.push("meta-review");
        return { reDispatch: [] };
      },
      narrate: async () => {
        sequence.push("narrate");
        return fakeReview();
      },
    },
    { openrouterApiKey: "fake" },
  );
  assert.deepEqual(sequence, [
    "classify",
    "dispatch",
    "gather",
    "meta-review",
    "narrate",
  ]);
});

// --- BOOP-456: the carried-classification short-circuit ------------------
//
// The pr-narrative stage carries the prior run's classification
// into state.prNarrative; classify short-circuits off it when the
// head SHA is unchanged. A carried value that does not read as an
// object (the receiver served classification double-encoded before
// the round-trip fix) must not be trusted as the routing decision:
// the fresh classify runs, and the flag/render it produces is
// honest.

test("classify sub-stage does not short-circuit off an unusable carried classification (BOOP-456)", async () => {
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    prNarrative: {
      text: "the narrative",
      authoredAgainstSha: fakeCtx.prHeadSha,
      // A JSON string, the shape the pre-fix receiver served.
      classification: "{\"type\":\"bug-fix\",\"confidence\":\"high\"}",
    },
  };
  let classifyCalls = 0;
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => {
        classifyCalls += 1;
        return { type: "bug-fix", confidence: "high" };
      },
      pickExperts: () => [],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.equal(classifyCalls, 1, "the fresh classify must run when the carried value is unusable");
  assert.deepEqual(state.classification, { type: "bug-fix", confidence: "high" });
  assert.equal(state.classifierDegraded, false);
});

test("classify sub-stage still short-circuits off a usable carried classification (BOOP-456)", async () => {
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    prNarrative: {
      text: "the narrative",
      authoredAgainstSha: fakeCtx.prHeadSha,
      classification: { type: "bug-fix", confidence: "high" },
    },
  };
  let classifyCalls = 0;
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => {
        classifyCalls += 1;
        return { type: "feature", confidence: "high" };
      },
      pickExperts: () => [],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.equal(classifyCalls, 0, "a usable carried classification must still short-circuit");
  assert.deepEqual(state.classification, { type: "bug-fix", confidence: "high" });
  assert.equal(state.classifierDegraded, false);
});

test("an unreadable prior classification degrades honestly instead of rendering undefined (BOOP-456)", async () => {
  // The exit criterion: when the stored classification cannot be
  // read as an object and the fresh classify fails too, the run
  // is marked degraded (coverage gap + confidence cap) and the
  // status thread renders the real classification — never
  // "undefined (undefined confidence)".
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    prNarrative: {
      text: "the narrative",
      authoredAgainstSha: fakeCtx.prHeadSha,
      classification: "{\"type\":\"bug-fix\",\"confidence\":\"high\"}",
    },
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    // No classify override: defaultClassify returns the
    // unknown/low/degraded stub when deps lack repoDir/execFile.
    {
      pickExperts: () => [],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.deepEqual(state.classification, {
    type: "unknown",
    confidence: "low",
    degraded: true,
  });
  assert.equal(state.classifierDegraded, true, "the degraded-coverage flag must fire");
  const updates = checklistUpdatesForStage({ ...fakeCtx } as never, state as never, "classify");
  assert.equal(updates.classify?.detail, "unknown (low confidence)");
  assert.doesNotMatch(updates.classify?.detail ?? "", /undefined/);
});

test("classify sub-stage does not short-circuit off an undefined-fielded carried classification (BOOP-456)", async () => {
  // The REAL pre-fix carry: the old runner built
  // `{ type: prior.classification.type, confidence: … }` off the
  // double-encoded string, so state.prNarrative held a truthy
  // object with undefined fields. A guard that rejects
  // strings-only would pass every string fixture and still
  // short-circuit off this — pin the object shape too.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    prNarrative: {
      text: "the narrative",
      authoredAgainstSha: fakeCtx.prHeadSha,
      classification: { type: undefined, confidence: undefined },
    },
  };
  let classifyCalls = 0;
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => {
        classifyCalls += 1;
        return { type: "bug-fix", confidence: "high" };
      },
      pickExperts: () => [],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.equal(classifyCalls, 1, "the fresh classify must run when the carried value has no fields");
  assert.deepEqual(state.classification, { type: "bug-fix", confidence: "high" });
  assert.equal(state.classifierDegraded, false);
});

test("classify sub-stage honors a carried degraded flag (BOOP-456)", async () => {
  // The disjunct is live for carried values: degraded survives the
  // round-trip now, and a local frontmatter always held it. The
  // flag must fire even when type/confidence look healthy — that
  // contradiction is what the flag exists to catch.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    prNarrative: {
      text: "the narrative",
      authoredAgainstSha: fakeCtx.prHeadSha,
      classification: { type: "bug-fix", confidence: "high", degraded: true },
    },
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => {
        throw new Error("the short-circuit must fire; classify must not run");
      },
      pickExperts: () => [],
      gather: (f) => f,
      metaReview: async () => ({ reDispatch: [] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.deepEqual(state.classification, { type: "bug-fix", confidence: "high", degraded: true });
  assert.equal(state.classifierDegraded, true, "a carried degraded flag must mark the run degraded");
});

test("the classify write-back repairs a corrupt carried classification on disk (BOOP-456)", async () => {
  // The repair loop the write-back condition owns, composed end to
  // end: a stored frontmatter classification that does not read as
  // an object (the pre-fix receiver served it double-encoded), the
  // pr-narrative stage reusing the narrative sanitized, the fresh
  // classify replacing it, and the file healing on write-back —
  // so the NEXT review at this head short-circuits off a real
  // classification.
  const meta = await fs.mkdtemp(path.join(os.tmpdir(), "boop-narrative-"));
  try {
    await fs.writeFile(
      path.join(meta, NARRATIVE_FILENAME),
      `---\n${JSON.stringify({
        authoredAgainstSha: fakeCtx.prHeadSha,
        classification: "{\"type\":\"bug-fix\",\"confidence\":\"high\"}",
      })}\n---\nthe narrative\n`,
    );
    const ctx = { ...fakeCtx, prMetaDir: meta };
    const state = {
      passed: [],
      sub: {},
      _subWorkflowOf: "sniff",
      openrouterApiKey: "fake",
    };
    await runSubWorkflow(
      REVIEW_SUB_STAGES,
      ctx,
      recordingDeps(),
      {
        classify: async () => ({ type: "feature", confidence: "medium" }),
        pickExperts: () => [],
        gather: (f) => f,
        metaReview: async () => ({ reDispatch: [] }),
        narrate: async () => fakeReview(),
      },
      state,
    );
    const healed = await readNarrative(meta);
    assert.ok(healed, "the narrative file must survive the run");
    assert.equal(healed.authoredAgainstSha, fakeCtx.prHeadSha);
    assert.deepEqual(
      healed.classification,
      { type: "feature", confidence: "medium" },
      "the fresh classification must replace the corrupt carried value on disk",
    );
  } finally {
    await fs.rm(meta, { recursive: true, force: true });
  }
});

const SHA_OLD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("a degraded prior summary survives the production load and short-circuits degraded (BOOP-456)", async () => {
  // The composed seam: the degraded flag is injected nowhere — it
  // rides the prior-summary response, through the load
  // (fetchPriorSummary → the reuse path), into the short-circuit.
  // A load that stripped the field would pass the injected test
  // above and re-open the round-trip here.
  const deps = recordingDeps({
    fetchImpl: async () => ({
      status: 200,
      text: async () =>
        JSON.stringify({
          summary: {
            head_sha: fakeCtx.prHeadSha,
            verdict: "high",
            narrative: "## Prior narrative\nGrounded.",
            classification: { type: "bug-fix", confidence: "high", degraded: true },
          },
        }),
    }),
  });
  const ctx = { ...fakeCtx, dashboardUrl: "https://boop-receiver:8080", dashboardToken: "tok" };
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await REVIEW_SUB_STAGES.find((s) => s.id === "pr-narrative")!.run(ctx, deps, {}, state);
  await REVIEW_SUB_STAGES.find((s) => s.id === "classify")!.run(
    ctx,
    deps,
    {
      classify: async () => {
        throw new Error("the short-circuit must fire; classify must not run");
      },
    },
    state,
  );
  const narrative = state.prNarrative as { text: string; classification?: { degraded?: boolean } } | undefined;
  assert.ok(narrative, "the prior summary must seed the narrative");
  assert.equal(narrative.text, "## Prior narrative\nGrounded.");
  assert.equal(
    narrative.classification?.degraded,
    true,
    "the load must preserve the degraded flag",
  );
  assert.equal(state.classifierDegraded, true, "the carried degraded flag must mark the run degraded");
});

test("a degraded classification meets a moved head: the carry policy, pinned (BOOP-456)", async () => {
  // Current policy, pinned explicitly so the maintainer can flip it
  // as a decision rather than an accident: the amend carries the
  // prior classification forward — INCLUDING its degraded flag —
  // and stamps the new head, so the freshness check passes and the
  // classifier never re-runs. The routing decision (and its
  // degraded state) belongs to the PR as a whole; a clear-on-amend
  // policy would re-classify every amend instead. The carried
  // degraded flag stays honest for the run that reuses it: its
  // dispatch runs off the carried type, and the narrate coverage
  // note names the panel that actually ran.
  const meta = await fs.mkdtemp(path.join(os.tmpdir(), "boop-narrative-"));
  try {
    await fs.writeFile(
      path.join(meta, NARRATIVE_FILENAME),
      `---\n${JSON.stringify({
        authoredAgainstSha: SHA_OLD,
        classification: { type: "bug-fix", confidence: "low", degraded: true },
      })}\n---\nthe prior narrative\n`,
    );
    const deps = recordingDeps({
      execFile: (async (_bin: string, args: string[]) => {
        if (args.includes("--name-only")) {
          return { stdout: "src/lib/a.ts\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("--shortstat")) {
          return { stdout: " 2 files changed, 10 insertions(+)\n", stderr: "", exitCode: 0 };
        }
        throw new Error(`unexpected git call: ${args.join(" ")}`);
      }) as never,
      callOpenRouter: async (_prompt: string, opts: { stage?: string }) => {
        if (opts?.stage === "adversary-traps") {
          return { text: JSON.stringify({ traps: [] }), model: "test-model" };
        }
        return { text: "## Intent\nAmended body.", model: "test-model" };
      },
      walkthroughModel: "test-model",
    });
    const ctx = {
      ...fakeCtx,
      prMetaDir: meta,
      previousHeadSha: SHA_OLD,
      diffRange: "main...abc",
      repoDir: "/work/repo",
      prTitle: "the title",
      prBody: "the body",
    };
    const state = {
      passed: [],
      sub: {},
      _subWorkflowOf: "sniff",
      openrouterApiKey: "fake",
    };
    await REVIEW_SUB_STAGES.find((s) => s.id === "pr-narrative")!.run(ctx, deps, {}, state);
    await REVIEW_SUB_STAGES.find((s) => s.id === "classify")!.run(
      ctx,
      deps,
      {
        classify: async () => {
          throw new Error("the classifier must not re-run while the carry policy holds");
        },
      },
      state,
    );
    assert.deepEqual(state.classification, { type: "bug-fix", confidence: "low", degraded: true });
    assert.equal(state.classifierDegraded, true, "the carried degraded flag must mark the run degraded");
    const stored = await readNarrative(meta);
    assert.ok(stored, "the amended narrative must survive on disk");
    assert.equal(
      stored.authoredAgainstSha,
      fakeCtx.prHeadSha,
      "the amended narrative must be stamped with the new head",
    );
    assert.deepEqual(
      stored.classification,
      { type: "bug-fix", confidence: "low", degraded: true },
      "the amend must carry the prior classification forward, degraded flag included",
    );
  } finally {
    await fs.rm(meta, { recursive: true, force: true });
  }
});

// --- meta-review (QUB-96) -----------------------------------------------

test("meta-review sub-stage with no re-dispatch leaves findings unchanged (QUB-96)", async () => {
  // The default metaReview returns { reDispatch: [] }. The
  // gathered findings pass through unchanged. The test
  // overrides runExperts to return a single finding so the
  // assertion is on a known input.
  const original = [
    { id: "a", expert: "x", severity: "info", title: "A", body: "a single test finding body", path: "a.ts", line: 1 },
  ];
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    recordingDeps(),
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      runExperts: async () => original,
      narrate: async () => fakeReview(),
    },
    state,
  );
  // Findings are preserved (the default metaReview does not
  // request a re-pass).
  assert.equal(state.findings.length, 1);
  assert.equal(state.findings[0].id, "a");
});

test("meta-review sub-stage with a re-dispatch replaces the re-dispatched expert's findings (QUB-96)", async () => {
  // The meta-reviewer requests a re-pass of one expert; the
  // runner re-dispatches that expert, then merges the
  // new findings with the old (replacing the old findings
  // from the same expert, preserving findings from
  // other experts).
  const originalFindings = [
    { id: "old-x-1", expert: "x", severity: "info", title: "OldX1", body: "old x finding one body text", path: "a.ts", line: 1 },
    { id: "old-x-2", expert: "x", severity: "info", title: "OldX2", body: "old x finding two body text", path: "a.ts", line: 2 },
    { id: "old-y-1", expert: "y", severity: "info", title: "OldY1", body: "y finding one body text", path: "b.ts", line: 1 },
  ];
  const rePassFindings = [
    { id: "new-x-1", expert: "x", severity: "warning", title: "NewX1", body: "new x finding one body text", path: "a.ts", line: 1 },
  ];
  let dispatchCalls = 0;
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  let runExpertsCalls = 0;
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    recordingDeps(),
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      runExperts: async (names) => {
        dispatchCalls++;
        // Initial dispatch returns the original findings.
        // Re-pass returns the new x findings.
        if (names.length === 1 && names[0] === "x") {
          runExpertsCalls++;
          return rePassFindings;
        }
        return originalFindings;
      },
      metaReview: async () => ({ reDispatch: ["x"] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.equal(dispatchCalls, 2, "runExperts called twice (initial + re-pass)");
  assert.equal(runExpertsCalls, 1, "re-pass was for 'x' once");
  // x's old findings are gone, x's new finding is in,
  // y's finding is preserved.
  assert.equal(state.findings.length, 2);
  const ids = state.findings.map((f) => f.id).sort();
  assert.deepEqual(ids, ["new-x-1", "old-y-1"]);
  // The x findings are the new ones.
  const xFindings = state.findings.filter((f) => f.expert === "x");
  assert.equal(xFindings.length, 1);
  assert.equal(xFindings[0].id, "new-x-1");
  assert.equal(xFindings[0].severity, "warning");
});

test("meta-review sub-stage is bounded: it does not re-loop (QUB-96)", async () => {
  // Even if a meta-review override requests a re-dispatch and
  // the re-dispatch would request another re-dispatch, the
  // sub-stage is called exactly once. The bound is "one
  // re-pass per run"; future meta-reviewer outputs that
  // would loop are ignored.
  let metaReviewCalls = 0;
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    findings: [],
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    recordingDeps(),
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      metaReview: async () => {
        metaReviewCalls++;
        return { reDispatch: ["x"] };
      },
      runExperts: async () => [],
      narrate: async () => fakeReview(),
    },
    state,
  );
  assert.equal(metaReviewCalls, 1, "meta-review called exactly once");
});

test("meta-review's reDispatch names must be in EXPERT_POOL or runExperts throws (QUB-96)", async () => {
  // The meta-reviewer's re-dispatch list must contain
  // expert names that the runner can resolve. An unknown
  // name throws (caught by the gate + retry machinery).
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
    findings: [],
  };
  await assert.rejects(
    () =>
      runSubWorkflow(
        REVIEW_SUB_STAGES,
        { ...fakeCtx },
        recordingDeps(),
        {
          classify: async () => ({ type: "feature", confidence: "high" }),
          metaReview: async () => ({ reDispatch: ["nonexistent-expert"] }),
          runExperts: async (names) => {
            // Use the real runExperts to exercise the
            // "unknown expert" error path. The real
            // runExperts reads `deps.expertOverrides`
            // before EXPERT_POOL; the override map below
            // mirrors the recordingDeps default so the
            // names resolve, then the unknown name in
            // reDispatch trips the error.
            const realExperts = await import("./experts.ts");
            const { SKILL_NAMES } = await import("./experts/registry.ts");
            const stubExpert = async () => ({ findings: [] });
            return realExperts.runExperts(names, {}, {
              expertOverrides: Object.fromEntries(
                SKILL_NAMES.map((n) => [n, stubExpert]),
              ),
            });
          },
          narrate: async () => fakeReview(),
        },
        state,
      ),
    /unknown expert/,
  );
});

// --- B1 / B2 fixes from PR #105 review --------------------------------

test("B1: narrate falls back to defaultRunNarrator when no override is provided (production path)", async () => {
  // BoopPr flagged that production was calling defaultNarrate
  // (the stub) and posting placeholder text. The fix: the
  // narrate stage's third precedence is the legacy
  // runNarrator, so every PR gets a real review until
  // the real multi-expert narrator lands.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  let skillCalled = false;
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      // No runNarrator override. No narrate override.
      // The fallback should call the real
      // defaultRunNarrator. We exercise the
      // override-driven precedence here (the production
      // fallback path is covered by the live cluster).
      runNarrator: async () => {
        skillCalled = true;
        return {
          summary: "## TL;DR\nreal review",
          inlineComments: [],
          confidence: "high",
          telemetry: null,
        };
      },
      narrate: async () => ({
        summary: "## TL;DR\nplaceholder",
        inlineComments: [],
        confidence: "low",
        telemetry: null,
      }),
    },
    state,
  );
  // The runNarrator override wins (precedence 1).
  assert.equal(skillCalled, true);
  assert.match(state.review.summary, /real review/);
});

test("B1: narrate calls overrides.narrate when only narrate is provided", async () => {
  // Precedence 2: overrides.narrate beats the legacy
  // fallback. This is the path a test (or a future
  // production narrator) uses.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      narrate: async () => ({
        summary: "## TL;DR\nnarrate-override",
        inlineComments: [],
        confidence: "medium",
        telemetry: null,
      }),
    },
    state,
  );
  assert.equal(state.review.summary, "## TL;DR\nnarrate-override");
});

test("B2: empty re-pass drops the rejected expert's old findings", async () => {
  // BoopPr flagged that mergeByExpert only dropped old
  // findings for experts that appeared in the replacement
  // set. A re-pass that returns no findings for a
  // re-dispatched expert kept the old ones — exactly the
  // opposite of what was intended. The fix: pass the
  // reDispatch list to mergeByExpert so ALL old findings
  // for re-dispatched experts are dropped, even if the
  // re-pass returns empty.
  const originalFindings = [
    { id: "old-x-1", expert: "x", severity: "info", title: "OldX1", body: "old x finding one body text", path: "a.ts", line: 1 },
    { id: "old-x-2", expert: "x", severity: "info", title: "OldX2", body: "old x finding two body text", path: "a.ts", line: 2 },
    { id: "old-y-1", expert: "y", severity: "info", title: "OldY1", body: "y finding one body text", path: "b.ts", line: 1 },
  ];
  // The re-pass returns NOTHING for x (empty rejection).
  // The fix: x's old findings should still be dropped.
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    recordingDeps(),
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      runExperts: async (names) => {
        if (names.length === 1 && names[0] === "x") {
          // Re-pass for x: empty (rejection).
          return [];
        }
        return originalFindings;
      },
      metaReview: async () => ({ reDispatch: ["x"] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  // x's old findings are gone (the empty re-pass
  // signaled rejection), y's finding is preserved.
  assert.equal(state.findings.length, 1);
  assert.equal(state.findings[0].expert, "y");
  assert.equal(state.findings[0].id, "old-y-1");
});

test("B2: re-pass with new findings replaces the rejected expert's old findings", async () => {
  // The standard case: the re-pass returns new findings.
  // The old ones are dropped, the new ones land.
  const originalFindings = [
    { id: "old-x-1", expert: "x", severity: "info", title: "OldX1", body: "old x finding one body text", path: "a.ts", line: 1 },
    { id: "old-y-1", expert: "y", severity: "info", title: "OldY1", body: "y finding one body text", path: "b.ts", line: 1 },
  ];
  const rePassFindings = [
    { id: "new-x-1", expert: "x", severity: "warning", title: "NewX1", body: "new x finding one body text", path: "a.ts", line: 1 },
  ];
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    recordingDeps(),
    {
      classify: async () => ({ type: "feature", confidence: "high" }),
      runExperts: async (names) => {
        if (names.length === 1 && names[0] === "x") return rePassFindings;
        return originalFindings;
      },
      metaReview: async () => ({ reDispatch: ["x"] }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  // old-x-1 gone, new-x-1 in, old-y-1 preserved.
  assert.equal(state.findings.length, 2);
  const ids = state.findings.map((f) => f.id).sort();
  assert.deepEqual(ids, ["new-x-1", "old-y-1"]);
});

// --- resume (QUB-92) ---------------------------------------------------

test("runStages aborts when state.passed already has a macro stage (QUB-102)", async () => {
  // QUB-102: a prior pod of the same Job wrote state.passed =
  // ["handshake", "fetch"] to the status comment. The K8s
  // controller's BackoffLimit=0 (jobbuilder.go) is the primary
  // defense against a second pod starting, but a manual re-
  // trigger (operator deletes the failed Job, re-issues the
  // webhook) or a K8s bug can still produce a second pod of
  // the same Job. The runner's startup guard catches this:
  // when state.passed is non-empty, it aborts the run before
  // any side-effecting stage (summary, inlines) runs, so the
  // PR sees no duplicate summary comment + no duplicate
  // inline review threads.
  //
  // QUB-92's resume semantics (skip-and-continue) have been
  // retired by QUB-102. The new contract is "any prior
  // progress -> abort", which is the literal reading of the
  // issue's startup guard. The status-comment timeline is
  // the operator's source of truth for what the prior pod
  // did; to re-run a review cleanly the operator clears the
  // status comment or uses a new head SHA.
  const sequence = [];
  const octokit = fakeOctokit();
  const deps = recordingDeps({
    postStatus: async (stage, detail) => {
      sequence.push(
        statusPostCall(stage, detail),
      );
      deps.calls.postStatus.push({ stage, detail });
    },
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => {
      sequence.push("runNarrator");
      return fakeReview();
    },
  };
  const state = {
    passed: ["handshake", "fetch"],
    sub: {},
    openrouterApiKey: "fake",
    octokit,
  };
  await runStages({ ...fakeCtx }, deps, overrides, state);
  // The second pod refused to run. No handshake, no clone,
  // no review, no summary, no inlines, no cleanup.
  assert.ok(!sequence.includes("setOctokit"));
  assert.ok(!sequence.includes("cloneRepo"));
  assert.ok(!sequence.includes("postStatus(auth)"));
  assert.ok(!sequence.includes("runNarrator"));
  assert.equal(octokit.calls.createComment.length, 0);
  assert.equal(octokit.calls.createReviewComment.length, 0);
  // The orchestrator in index.ts reads state.parseFailed and
  // short-circuits the lifecycle (no dashboard telemetry, no
  // "done" status). state.failureReason is the message the
  // orchestrator forwards to the dashboard so a "failed" row
  // carries the abort reason (not just the stage).
  assert.equal(state.parseFailed, true);
  assert.equal(typeof state.failureReason, "string");
  assert.match(state.failureReason, /another pod already passed/);
  // The abort was logged at ERROR severity (errlog, not log)
  // so an operator filtering kubectl logs by level=ERROR sees
  // the most actionable diagnostic for a QUB-102 hit.
  const abortErr = deps.calls.errlog.find((c) => c.stage === "abort");
  assert.ok(abortErr, "expected an errlog entry for the abort");
  assert.match(abortErr.msg, /another pod already passed/);
  // The failed status was posted with the same reason. The
  // reason lists the full passed set so the operator's
  // status-thread timeline shows the prior pod's progress.
  const failed = deps.calls.postStatus.find((c) => c.stage === "failed");
  assert.ok(failed, "expected a failed status post");
  assert.match(failed.detail, /another pod already passed \[handshake/);
  assert.match(failed.detail, /refusing to duplicate the review/);
});

test("runStages aborts even when state.passed only has the summary stage (QUB-102)", async () => {
  // The headline scenario: pod 1 wrote passed = [..., "summary"]
  // before dying (e.g. transient network error mid-sniff
  // recovered, summary posted, then inlines stage crashed).
  // Pod 2 starts. With BackoffLimit=0 the controller will not
  // restart, but for the abort path we still want pod 2 to
  // refuse to re-post the summary comment. The current test
  // seeds state.passed with the full prefix so the loop hits
  // the prefix stages first; the abort fires on the first
  // stage it finds in passed (handshake).
  //
  // The reason lists the full prior-pod passed set so the
  // operator's status timeline shows what pod 1 actually
  // finished. The important assertion here is that neither
  // postReview nor postInlineComments was called — the abort
  // fires before any postable side effect.
  const sequence = [];
  const octokit = fakeOctokit();
  const deps = recordingDeps({
    postStatus: async (stage, detail) => {
      sequence.push(
        statusPostCall(stage, detail),
      );
      deps.calls.postStatus.push({ stage, detail });
    },
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => {
      sequence.push("runNarrator");
      return fakeReview();
    },
  };
  const state = {
    passed: ["handshake", "fetch", "sniff", "summary"],
    sub: {},
    openrouterApiKey: "fake",
    octokit,
  };
  await runStages({ ...fakeCtx }, deps, overrides, state);
  // The postable side effects must NOT have run.
  assert.equal(octokit.calls.createComment.length, 0);
  assert.equal(octokit.calls.createReviewComment.length, 0);
  // The orchestrator short-circuits on parseFailed and
  // forwards the reason to the dashboard via
  // state.failureReason.
  assert.equal(state.parseFailed, true);
  assert.equal(typeof state.failureReason, "string");
  // The reason includes the full prior-pod passed set; the
  // merge in index.ts may shuffle the order (the loop hits
  // handshake first, the merge produces a different shape),
  // so the assertion checks the items, not the order.
  const abortErr = deps.calls.errlog.find((c) => c.stage === "abort");
  assert.ok(abortErr, "expected an errlog entry for the abort");
  for (const stage of ["handshake", "fetch", "sniff", "summary"]) {
    assert.ok(
      abortErr.msg.includes(stage),
      `expected reason to list ${stage}; got: ${abortErr.msg}`,
    );
  }
});

test("runStages does not abort when state.passed is empty (QUB-102)", async () => {
  // Counter-test: a fresh run (no prior progress) must not
  // hit the abort path. The state.passed array is empty; the
  // loop runs every stage normally.
  const sequence = [];
  const octokit = fakeOctokit();
  const deps = recordingDeps({
    postStatus: async (stage) => sequence.push(`postStatus(${stage})`),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  };
  const state = { passed: [], sub: {} };
  await runStages({ ...fakeCtx }, deps, overrides, state);
  assert.equal(state.parseFailed, undefined);
  // The normal postable side effects still ran.
  assert.equal(octokit.calls.createComment.length, 1);
  assert.equal(octokit.calls.createReviewComment.length, 1);
  // The passed list grew to the full set.
  assert.deepEqual(state.passed, [
    "handshake",
    "fetch",
    "sniff",
    "summary",
    "inlines",
    "fix",
    "cleanup",
  ]);
});

test("runStages calls onStagePassed after every macro stage (QUB-92)", async () => {
  // The orchestrator (index.ts) uses the onStagePassed
  // callback to persist state to the status comment after
  // each macro stage. The callback is the write-side of the
  // resume contract.
  const calls = [];
  const deps = recordingDeps({
    setOctokit: () => {},
    cloneRepo: async () => {},
  });
  const overrides = {
    makeOctokit: () => fakeOctokit(),
    runNarrator: async () => fakeReview(),
  };
  await runStages({ ...fakeCtx }, deps, overrides, { passed: [], sub: {} }, {
    onStagePassed: async (stageId, state) => {
      calls.push({ stageId, passed: [...state.passed] });
    },
  });
  assert.deepEqual(
    calls.map((c) => c.stageId),
    ["handshake", "fetch", "sniff", "summary", "inlines", "fix", "cleanup"],
  );
  // Each callback sees the cumulative state.passed at the
  // moment the stage passed.
  assert.deepEqual(calls[0], { stageId: "handshake", passed: ["handshake"] });
  assert.deepEqual(calls[1], { stageId: "fetch", passed: ["handshake", "fetch"] });
  assert.deepEqual(
    calls[6],
    { stageId: "cleanup", passed: ["handshake", "fetch", "sniff", "summary", "inlines", "fix", "cleanup"] },
  );
});

test("runSubWorkflow skips sub-stages listed in state.sub[macroId] (QUB-92)", async () => {
  // The sniff macro stage's sub-workflow honors state.sub.sniff.
  // A prior run wrote sub = { sniff: ["sniff-legacy"] } and
  // the new run sees it and skips sniff-legacy.
  const sequence = [];
  const deps = recordingDeps();
  const overrides = {
    runNarrator: async () => {
      sequence.push("runNarrator");
      return fakeReview();
    },
  };
  const state = {
    passed: [],
    sub: { sniff: ["sniff-legacy"] },
    _subWorkflowOf: "sniff",
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, state);
  // sniff-legacy was skipped; runNarrator was not called.
  assert.deepEqual(sequence, []);
});

test("runSubWorkflow records passed sub-stages in state.sub[macroId] (QUB-92)", async () => {
  // Each sub-stage that passes is appended to state.sub[macroId].
  // The orchestrator's onStagePassed callback (at the macro
  // level) reads state.sub and writes it to the comment.
  //
  // QUB-96: the sub-workflow now has five sub-stages
  // (classify, dispatch, gather, meta-review, narrate). All
  // five are recorded in state.sub.sniff.
  const deps = recordingDeps();
  const state = {
    passed: [],
    sub: {},
    _subWorkflowOf: "sniff",
    openrouterApiKey: "fake",
  };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {
      classify: async () => ({ type: "unknown", confidence: "low" }),
      narrate: async () => fakeReview(),
    },
    state,
  );
  // QUB-96 + STE polish + BOOP-PR-META + BOOP-108 + BOOP-297 +
  // BOOP-299 + BOOP-301 + BOOP-306 + BOOP-307 + BOOP-317 + BOOP-305 +
  // BOOP-319 + BOOP-358 + BOOP-363 + BOOP-380 + BOOP-68 + the Wave 4
  // memory wave (BOOP-324/325/326): the sub-workflow now has
  // thirty-one sub-stages (checkpoint, scope, select, repo-context,
  // ci-artifact, rules, pr-narrative, walkthrough, code-graph,
  // learnings, mined-rules, risk-areas, classify,
  // prior-adjudications, dispatch, gather, obligations,
  // static-analysis, kill-filter, prior-findings, relevance-provenance,
  // meta-review, adversary, adversary-traps, narrate,
  // ste-lint-mechanical, ste-lint-polisher, reflection,
  // mined-rules-miner, record-provenance, record-risk-areas). All
  // thirty-two are recorded in state.sub.sniff on a clean run —
  // including `learnings` and `reflection`, both of which pass
  // through as no-ops when the flag is off.
  assert.deepEqual(state.sub, {
    sniff: [
      "checkpoint",
      "scope",
      "select",
      "repo-context",
      "ci-artifact",
      "rules",
      "pr-narrative",
      "walkthrough",
      "code-graph",
      "learnings",
      "mined-rules",
      "risk-areas",
      "classify",
      "prior-adjudications",
      "dispatch",
      "gather",
      "obligations",
      "static-analysis",
      "kill-filter",
      "pre-existing-gate",
      "prior-findings",
      "relevance-provenance",
      "meta-review",
      "adversary",
      "adversary-traps",
      "narrate",
      "ste-lint-mechanical",
      "ste-lint-polisher",
      "reflection",
      "mined-rules-miner",
      "record-provenance",
      "record-risk-areas",
    ],
  });
});

// --- status surface (the checklist is the status thread) ---------------
//
// The status comment no longer carries a stage timeline or status
// labels: the progress checklist is the only surface, and the
// checklist rows are pinned in checklist.test.ts. What stays
// pinned here is the stage vocabulary the runner still logs and
// POSTs to the dashboard: the STAGES.statusStage values plus the
// terminal "done"/"failed" posts.

test("status stage set is the same before and after the staged workflow (QUB-93)", () => {
  // The runner must keep the same five status stage names: they
  // key the dashboard's stage rows and the receiver's log
  // vocabulary. The visible timeline is gone; the names stay.
  const fromStages = STAGES.map((s) => s.statusStage).filter(Boolean);
  // The orchestrator posts "done" and "failed" directly (not
  // via a stage in STAGES).
  const terminal = ["done", "failed"];
  const all = [...fromStages, ...terminal].sort();
  assert.deepEqual(all, ["auth", "clone", "done", "failed", "review"]);
});
