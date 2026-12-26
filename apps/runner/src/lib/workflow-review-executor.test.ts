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

test("handshake reads the OpenRouter key from the mount, ignoring any env value (BOOP-293)", async () => {
  const readPaths: string[] = [];
  const deps = recordingDeps({
    // The fixture default returns "fake" for every path; only the
    // OpenRouter mount differs so the assertion can tell the two
    // candidate keys apart.
    fs: {
      readFile: async (path: string) => {
        readPaths.push(path);
        return path === "/fake/or" ? "key-from-the-mounted-file" : "fake";
      },
    } as never,
    env: { OPENROUTER_API_KEY: "placeholder", BOOP_OPENROUTER_API_KEY: "key-from-the-env" } as never,
  });
  const state = {};
  await runStages({ ...fakeCtx }, deps, {
    makeOctokit: () => fakeOctokit(),
    // A parse-error review keeps summary + inlines from posting,
    // so the test stays off the network and only handshake is
    // under test.
    runNarrator: async () => ({
      summary: "",
      inlineComments: [],
      confidence: "low",
      parseError: "no structured block",
    }),
  }, state);
  assert.ok(
    readPaths.includes("/fake/or"),
    `handshake must read ctx.openrouterKeyPath; read ${JSON.stringify(readPaths)}`,
  );
  assert.equal(
    deps.env.OPENROUTER_API_KEY,
    "key-from-the-mounted-file",
    "the mounted file wins; the env value must not reach the SDK",
  );
});

test("runStages walks every macro stage in order", async () => {
  const sequence = [];
  // The fakeOctokit's createComment / createReviewComment are
  // wrapped to push to `sequence` so the test can assert on the
  // full order (the postStatus calls are also pushed, and the
  // github.ts side effects of summary + inlines are pushed
  // here). The wrapping preserves the underlying call recording
  // on `octokit.calls` for body / path assertions.
  const calls = { createComment: [], createReviewComment: [] };
  const octokit = {
    calls,
    rest: {
      issues: {
        createComment: async (args) => {
          calls.createComment.push(args);
          sequence.push("createComment");
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          calls.createReviewComment.push(args);
          sequence.push("createReviewComment");
          return { data: { id: 1 } };
        },
      },
    },
  };
  const deps = recordingDeps({
    postStatus: async (stage) => {
      sequence.push(`postStatus(${stage})`);
    },
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: (token) => {
      sequence.push(`makeOctokit(${token})`);
      return octokit;
    },
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return fakeReview();
    },
  };
  await runStages({ ...fakeCtx }, deps, overrides, {});
  // The macro order is what QUB-93 pins. auth -> clone -> review
  // is the user-visible status thread; the createComment /
  // createReviewComment calls are the silent side effects of
  // summary + inlines (no separate status line). cleanup is
  // gated on re-review + botLogin and does not run on the
  // first-review happy path.
  assert.deepEqual(sequence, [
    "makeOctokit(ghs_token)",
    "setOctokit",
    "postStatus(auth)",
    "cloneRepo",
    "postStatus(clone)",
    "runNarrator",
    "postStatus(review)",
    "createComment",
    "createReviewComment",
  ]);
  // The summary stage posted a comment with the head-SHA marker
  // (used by the resume PR to detect an existing summary).
  assert.match(octokit.calls.createComment[0].body, /boop-head-sha/);
  // The inlines stage posted a review comment for the one
  // inline the fake review declared.
  assert.equal(octokit.calls.createReviewComment.length, 1);
  assert.equal(octokit.calls.createReviewComment[0].path, "src/foo.ts");
});

test("runStages skips summary + inlines when review has no summary", async () => {
  // Mirrors the parse-failure path. The sniff stage returns a
  // review with summary=""; the summary stage posts failed and
  // sets state.parseFailed; the inlines stage short-circuits.
  const sequence = [];
  const deps = recordingDeps({
    postStatus: async (stage, detail) =>
      sequence.push(statusPostCall(stage, detail)),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => fakeOctokit(),
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return {
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: "no structured block",
      };
    },
  };
  const state = {};
  await runStages({ ...fakeCtx }, deps, overrides, state);
  assert.equal(state.parseFailed, true);
  // No "done" status — the summary stage posted "failed" and the
  // orchestrator in index.ts will surface the dashboard
  // "failed" + return without posting done. cleanup is also
  // skipped because the new review never landed.
  assert.deepEqual(sequence, [
    "setOctokit",
    "postStatus(auth)",
    "cloneRepo",
    "postStatus(clone)",
    "runNarrator",
    "postStatus(review)",
    'postStatus(failed: summary parse failed: no structured block)',
  ]);
});

test("runStages threads state between stages (handshake → fetch → sniff)", async () => {
  // The state object is the contract between stages. A future
  // PR that renames state.octokit / state.installationToken /
  // state.review would silently break the orchestrator in
  // index.ts; this test pins the keys.
  let receivedOpenrouterKey = null;
  const octokit = fakeOctokit();
  const deps = recordingDeps();
  const overrides = {
    makeOctokit: (token) => {
      const o = octokit;
      o.token = token;
      return o;
    },
    runNarrator: async (apiKey) => {
      receivedOpenrouterKey = apiKey;
      return fakeReview();
    },
  };
  const state = {};
  await runStages({ ...fakeCtx }, deps, overrides, state);
  assert.ok(state.octokit, "handshake must populate state.octokit");
  assert.equal(state.octokit.token, "ghs_token");
  assert.equal(typeof state.installationToken, "string");
  assert.equal(state.providerApiKey, "fake");
  assert.ok(state.review, "sniff must populate state.review");
  assert.equal(receivedOpenrouterKey, "fake", "sniff must read providerApiKey from state");
});

test("local-mode handshake uses BOOP_LOCAL_INSTALLATION_TOKEN when set (review.ts --mode=runner-clone)", async () => {
  // review.ts --mode=runner-clone skips the manual clone and
  // lets the runner's real cloneRepo() run end-to-end. cloneRepo
  // reads state.installationToken and writes it into the
  // git-credential store helper file. The default local-mode
  // value "local" would write a literal "local" token into the
  // URL, which fails auth on real github.com clones. This test
  // pins the BOOP_LOCAL_INSTALLATION_TOKEN env-var seam so a
  // future refactor that drops it silently doesn't break the
  // runner-clone mode without any test failing.
  let passedToken = null;
  const octokit = fakeOctokit();
  const deps = recordingDeps();
  deps.env = { ...deps.env, BOOP_LOCAL_INSTALLATION_TOKEN: "ghp_localop" };
  deps.cloneRepo = async (token) => { passedToken = token; };
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  };
  const localCtx = { ...fakeCtx, localReview: true };
  const state = {};
  await runStages({ ...localCtx }, deps, overrides, state);
  assert.equal(passedToken, "ghp_localop", "cloneRepo must receive BOOP_LOCAL_INSTALLATION_TOKEN verbatim in local mode");
  assert.equal(state.installationToken, "ghp_localop", "state.installationToken must reflect the env-var override");
});

test("local-mode handshake defaults to 'local' when BOOP_LOCAL_INSTALLATION_TOKEN is unset", async () => {
  // The pre-existing local-review behaviour: no App mint, no
  // gh token, installationToken = "local". cloneRepo's
  // callers in local mode never actually run (review.ts
  // stubs deps.cloneRepo), so the literal "local" value never
  // reaches a real `git` invocation. Pin it so the regression
  // is visible if a refactor flips the default.
  let passedToken = null;
  const octokit = fakeOctokit();
  const deps = recordingDeps();
  deps.cloneRepo = async (token) => { passedToken = token; };
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  };
  const localCtx = { ...fakeCtx, localReview: true };
  const state = {};
  await runStages({ ...localCtx }, deps, overrides, state);
  assert.equal(passedToken, "local", "default local-mode token must remain 'local' to preserve the no-op-clone contract");
  assert.equal(state.installationToken, "local");
});

test("runStages passes the runNarrator override through to the narrate stage", async () => {
  // The lib-split refactor in PR #71 introduced the overrides
  // hook so tests can stub runNarrator without monkey-
  // patching the module. The QUB-89 refactor must preserve
  // that hook.
  const octokit = fakeOctokit();
  const deps = recordingDeps();
  const overrides = {
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  };
  let called = false;
  overrides.runNarrator = async (...args) => {
    called = true;
    return fakeReview();
  };
  await runStages({ ...fakeCtx }, deps, overrides, {});
  assert.equal(called, true, "overrides.runNarrator must be honored");
});

// --- runSubWorkflow executor --------------------------------------------

test("runSubWorkflow walks every sub-stage in order", async () => {
  // The sub-workflow executor is the primitive that the macro
  // sniff stage uses. QUB-95 expanded the list to four
  // sub-stages; QUB-96 inserted meta-review between
  // gather and narrate.
  //
  // The sub-stage gates require state.providerApiKey; the
  // macro handshake stage populates it, so we set it here for
  // the direct runSubWorkflow call.
  const sequence = [];
  const deps = recordingDeps();
  const overrides = {
    pickExperts: (classification) => {
      sequence.push("pickExperts");
      return ["stub-expert"];
    },
    runExperts: async () => {
      sequence.push("runExperts");
      return [
        {
          id: "stub-1",
          expert: "stub-expert",
          severity: "info",
          title: "T",
          body: "b",
          path: "src/foo.ts",
          line: 1,
        },
      ];
    },
    gather: (findings) => {
      sequence.push("gather");
      return findings;
    },
    metaReview: async () => {
      sequence.push("meta-review");
      return { reDispatch: [] };
    },
    narrate: async (findings) => {
      sequence.push("narrate");
      return {
        summary: "## TL;DR\nstub",
        inlineComments: findings.map((f) => ({
          path: f.path,
          line: f.line,
          body: f.body,
        })),
        confidence: "medium",
        telemetry: null,
      };
    },
  };
  await runSubWorkflow(REVIEW_SUB_STAGES, { ...fakeCtx }, deps, overrides, {
    providerApiKey: "fake",
  });
  assert.deepEqual(sequence, [
    "pickExperts",
    "runExperts",
    "gather",
    "meta-review",
    "narrate",
  ]);
});

test("runSubWorkflow supports a custom sub-stage list (test seam)", async () => {
  // QUB-95 / QUB-96 will pass their own sub-stage lists to
  // runSubWorkflow. The executor must accept any list, not just
  // the module-level REVIEW_SUB_STAGES export.
  const calls = [];
  const stages = [
    { id: "a", gate: async () => ({ ok: true }), run: async () => { calls.push("a"); } },
    { id: "b", gate: async () => ({ ok: true }), run: async () => { calls.push("b"); } },
    { id: "c", gate: async () => ({ ok: true }), run: async () => { calls.push("c"); } },
  ];
  await runSubWorkflow(stages, { ...fakeCtx }, recordingDeps(), {}, {});
  assert.deepEqual(calls, ["a", "b", "c"]);
});

// --- gate contract (QUB-90) --------------------------------------------

test("every macro stage has a gate function (QUB-90)", () => {
  // Pinned by QUB-90. A stage without a gate would silently
  // skip the precondition check; the run would be invoked
  // with invalid state and crash downstream.
  for (const stage of STAGES) {
    assert.equal(typeof stage.gate, "function", `${stage.id}: gate must be a function`);
  }
});

test("every sub-stage has a gate function (QUB-90)", () => {
  for (const stage of REVIEW_SUB_STAGES) {
    assert.equal(typeof stage.gate, "function", `${stage.id}: gate must be a function`);
  }
});

test("a failed gate sets state.parseFailed and short-circuits the run (QUB-90)", async () => {
  // The summary gate returns {ok: false, reason: "summary
  // parse failed: <X>"} when the review has no summary. The
  // executor must NOT throw (a parse failure is "expected" —
  // the LLM might not produce a structured block); it sets
  // state.parseFailed and returns. The orchestrator in
  // index.ts checks state.parseFailed and short-circuits
  // the lifecycle. The status thread sees the gate's reason
  // verbatim as the "failed" status line.
  const sequence = [];
  const deps = recordingDeps({
    postStatus: async (stage, detail) =>
      sequence.push(statusPostCall(stage, detail)),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: () => fakeOctokit(),
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return {
        summary: "",
        inlineComments: [],
        confidence: "low",
        parseError: "no structured block",
      };
    },
  };
  const state = {};
  // runStages returns normally (no throw) on a gate failure.
  const result = await runStages({ ...fakeCtx }, deps, overrides, state);
  assert.equal(result, state);
  assert.equal(state.parseFailed, true);
  // QUB-102: state.failureReason mirrors the gate's reason
  // so the orchestrator forwards it to the dashboard. The
  // dashboard row's `error` field then reads "summary parse
  // failed: no structured block", not just "failed".
  assert.equal(state.failureReason, "summary parse failed: no structured block");
  // The summary stage was never reached (the gate caught the
  // empty review before the run). The inlines + cleanup
  // stages were also skipped.
  assert.deepEqual(sequence, [
    "setOctokit",
    "postStatus(auth)",
    "cloneRepo",
    "postStatus(clone)",
    "runNarrator",
    "postStatus(review)",
    'postStatus(failed: summary parse failed: no structured block)',
  ]);
});

test("a passing gate proceeds to the run (QUB-90)", async () => {
  // Sanity check: a stage whose gate returns {ok: true}
  // runs normally. The summary stage's gate on a valid
  // review lets the run call postReview, which calls
  // createComment on the Octokit.
  const sequence = [];
  const calls = { createComment: [], createReviewComment: [] };
  const octokit = {
    calls,
    rest: {
      issues: {
        createComment: async (args) => {
          calls.createComment.push(args);
          sequence.push("createComment");
          return { data: { id: 1, body: args.body } };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          calls.createReviewComment.push(args);
          sequence.push("createReviewComment");
          return { data: { id: 1 } };
        },
      },
    },
  };
  const deps = recordingDeps({
    postStatus: async (stage) => sequence.push(`postStatus(${stage})`),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async (_token, _ctx, d) => {
      sequence.push("cloneRepo");
      await d.postStatus("clone");
    },
  });
  const overrides = {
    makeOctokit: (token) => {
      sequence.push(`makeOctokit(${token})`);
      return octokit;
    },
    runNarrator: async (_apiKey, _ctx, d) => {
      sequence.push("runNarrator");
      await d.postStatus("review");
      return fakeReview();
    },
  };
  const state = {};
  const result = await runStages({ ...fakeCtx }, deps, overrides, state);
  assert.equal(result, state);
  assert.equal(state.parseFailed, undefined);
  // The summary gate passed; postReview was called; the
  // inlines gate passed; postInlineComments was called.
  assert.ok(sequence.includes("createComment"));
  assert.ok(sequence.includes("createReviewComment"));
  // No "failed" status was posted.
  assert.ok(!sequence.some((s) => s.startsWith("postStatus(failed")));
});

test("the inlines stage stamps findings with the landed inline's comment id (BOOP-437)", async () => {  // The wiring is the feature: attachFindingCommentIds only helps if
  // the stage actually calls it. Both halves are unit-tested
  // separately, so this drives inlinesStage end to end from
  // state.review through postInlineComments to state.findings — with
  // raw `b1` / `F-2` tags, so a join that assumes canonical narrator
  // tags fails here instead of shipping a missing posted_comment_id.
  const octokit = {
    rest: {
      issues: { createComment: async () => ({ data: {} }) },
      pulls: {
        listReviewComments: async () => ({ data: [] }),
        createReviewComment: async (args: { path: string }) => ({
          data: { id: args.path === "src/a.ts" ? 777 : 888 },
        }),
      },
    },
  };
  const state = {
    octokit,
    review: {
      summary: "## TL;DR\nLooks good.",
      inlineComments: [
        { path: "src/a.ts", line: 10, body: "x", narratorId: "b1" },
        { path: "src/b.ts", line: 4, body: "y", narratorId: "F-2" },
      ],
      confidence: "high",
      telemetry: null,
    },
    findings: [
      {
        id: "B-1",
        expert: "behavior",
        severity: "blocking",
        title: "t",
        body: "b",
        path: "src/a.ts",
        line: 10,
      },
      {
        id: "F-2",
        expert: "behavior",
        severity: "follow-up",
        title: "t2",
        body: "b2",
        path: "src/b.ts",
        line: 4,
      },
    ],
  } as unknown as State;
  const inlines = STAGES.find((s) => s.id === "inlines");
  assert.ok(inlines);
  await inlines.run({ ...fakeCtx }, recordingDeps(), {}, state);
  assert.equal(state.findings?.[0]?.postedCommentId, 777);
  assert.equal(state.findings?.[1]?.postedCommentId, 888);
});

test("a sub-stage gate failure surfaces as state.parseFailed (QUB-90)", async () => {
  // The sub-workflow executor returns on a sub-stage gate
  // failure (same shape as the macro executor). The state
  // gets parseFailed = true; the macro `sniff` stage's run
  // returns; the next macro stage's gate (in this test
  // nothing follows because the sub-stage was the only
  // sub-stage) sees parseFailed implicitly via the next
  // gate's check.
  //
  // Direct test: call runSubWorkflow on REVIEW_SUB_STAGES
  // with an empty state. The sub-stage gate fails on the
  // missing providerApiKey; the executor sets
  // state.parseFailed and returns.
  const deps = recordingDeps();
  const state = {};
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    {},
    state,
  );
  assert.equal(state.parseFailed, true);
  // The sub-stage gate's reason is the "failed" status.
  const last = deps.calls.postStatus[deps.calls.postStatus.length - 1];
  assert.equal(last.stage, "failed");
  assert.equal(last.detail, "no model provider api key");
});

test("gate failure is soft: a thrown run still propagates (QUB-90 boundary)", async () => {
  // Gate failures are "soft" — the executor returns and sets
  // state.parseFailed. Run-time errors (a thrown stage) are
  // "hard" — they propagate out of the executor. The
  // distinction is what QUB-91 (retry) builds on: a hard
  // throw can be caught and retried; a soft gate failure
  // is the executor's final answer for that stage.
  const sequence = [];
  const deps = recordingDeps({
    postStatus: async (stage) => sequence.push(`postStatus(${stage})`),
    setOctokit: () => sequence.push("setOctokit"),
    cloneRepo: async () => { throw new Error("cloneRepo blew up"); },
  });
  await assert.rejects(
    () => runStages({ ...fakeCtx }, deps, {}, {}),
    /cloneRepo blew up/,
    "a run-time error from a stage must propagate out of the executor",
  );
  // The auth + clone statuses were attempted; the run-time
  // error happened before the clone status PATCH.
  assert.ok(sequence.includes("postStatus(auth)"));
});

// --- retry policy (QUB-91) ----------------------------------------------

test("a retryable stage that throws retries up to stageMaxAttempts times (QUB-91)", async () => {
  // A flaky LLM call retries with bounded attempts. The
  // stageMaxAttempts = 3 + a no-op sleep so the test doesn't
  // wait. After 3 attempts, the run throws (the executor
  // rethrows the last error).
  let calls = 0;
  const stages = [
    {
      id: "flaky",
      retryable: true,
      gate: async () => ({ ok: true }),
      run: async () => {
        calls++;
        throw new Error(`flaky ${calls}`);
      },
    },
  ];
  const deps = recordingDeps({
    sleep: async () => {},
    stageMaxAttempts: 3,
  });
  await assert.rejects(
    () => runSubWorkflow(stages, { ...fakeCtx }, deps, {}, {}),
    /flaky 3/,
    "after the bound, the run throws the last error",
  );
  assert.equal(calls, 3, "retried exactly stageMaxAttempts times");
});

test("a retryable gate that fails retries up to stageMaxAttempts times (QUB-91)", async () => {
  // A gate that returns {ok: false} on a retryable stage
  // retries the gate (cheap) until the bound; then the
  // executor soft-fails (state.parseFailed = true, no throw).
  let gateCalls = 0;
  let runCalls = 0;
  const stages = [
    {
      id: "flaky-gate",
      retryable: true,
      gate: async () => {
        gateCalls++;
        return { ok: false, reason: "still bad" };
      },
      run: async () => {
        runCalls++;
      },
    },
  ];
  const deps = recordingDeps({
    sleep: async () => {},
    stageMaxAttempts: 3,
  });
  const state = {};
  await runSubWorkflow(stages, { ...fakeCtx }, deps, {}, state);
  assert.equal(gateCalls, 3, "gate was called exactly stageMaxAttempts times");
  assert.equal(runCalls, 0, "run was never called (gate kept failing)");
  assert.equal(state.parseFailed, true, "soft fail on gate retry exhaustion");
});

test("a non-retryable stage that throws rethrows immediately (QUB-91)", async () => {
  // A stage with retryable: false does not retry. The
  // existing parse-failure path (summary gate) and auth-style
  // errors land here.
  let calls = 0;
  const stages = [
    {
      id: "no-retry",
      retryable: false,
      gate: async () => ({ ok: true }),
      run: async () => {
        calls++;
        throw new Error("auth blew up");
      },
    },
  ];
  const deps = recordingDeps({
    sleep: async () => {},
    stageMaxAttempts: 3,
  });
  await assert.rejects(
    () => runSubWorkflow(stages, { ...fakeCtx }, deps, {}, {}),
    /auth blew up/,
  );
  assert.equal(calls, 1, "no retry on a non-retryable stage");
});

test("an error with nonRetryable: true is not retried even on a retryable stage (QUB-91)", async () => {
  // A future PR can mark specific errors as non-retryable by
  // attaching {nonRetryable: true}. The retry helper checks
  // the flag and rethrows immediately. Today the codebase
  // doesn't attach the flag anywhere; this test pins the
  // contract for a future caller.
  let calls = 0;
  const stages = [
    {
      id: "schema-error",
      retryable: true,
      gate: async () => ({ ok: true }),
      run: async () => {
        calls++;
        const err = new Error("schema mismatch");
        err.nonRetryable = true;
        throw err;
      },
    },
  ];
  const deps = recordingDeps({
    sleep: async () => {},
    stageMaxAttempts: 3,
  });
  await assert.rejects(
    () => runSubWorkflow(stages, { ...fakeCtx }, deps, {}, {}),
    /schema mismatch/,
  );
  assert.equal(calls, 1, "nonRetryable: true short-circuits the retry");
});

test("a permanent 402 through the real narrator synthesizes a partial review carrying the findings (BOOP-386)", async () => {
  // A narrator override skips the try/catch this test exercises,
  // so this test threads a throwing callOpenRouter through the
  // real runNarrator (skipSkill keeps the prompt trivial). The
  // error arrives in the wrapped SDK shape (wrapSdkError
  // output): statusCode + the response body on errorBody.
  //
  // The fixture must keep the permanent-402 shape explicit:
  // statusCode 402 AND a body naming openrouter_credits is what
  // isPermanent402 classifies as credits exhausted (a transient
  // in_flight_budget 402 follows the same synthesis path, so the
  // shape assertion pins which branch this test drove).
  //
  // Contract: the call layer failed the narrator on the first
  // attempt (no retry on a dead account), and the narrate stage
  // synthesizes the partial-failure review instead of rethrowing
  // — the experts' findings ship, labelled not-an-approval at
  // confidence low, with narrateFailed set so the merge signal
  // never rests on a review the narrator did not write.
  // Rethrowing posted nothing: the reviewed-nothing failure.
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
    sleep: async () => {},
    stageMaxAttempts: 3,
  });
  deps.callOpenRouter = async () => {
    throw permanent402;
  };
  const ctx = {
    ...fakeCtx,
    skipSkill: true,
    openrouterModel: "test/model",
    paths: { repoDir: "/work/repo" },
  };
  const state = {
    passed: [],
    sub: {},
    providerApiKey: "fake",
    findings: [{ id: "B-1", body: "a valid finding", path: "src/foo.ts", line: 1 }],
    walkthrough: "(walkthrough unavailable — experts are reading the diff directly)",
  };
  const narrateStage = REVIEW_SUB_STAGES.find((s) => s.id === "narrate");
  // Must resolve: a permanent 402 no longer fails the narrate stage.
  await narrateStage.run(ctx, deps, {}, state);
  const review = (state as { review?: { summary: string; confidence: string; inlineComments: Array<{ path: string; line: number; body: string }> } }).review;
  assert.ok(review, "a synthesized partial review must be set on a permanent 402");
  // Findings carried: the expert finding ships as an inline comment.
  assert.equal(review.inlineComments.length, 1);
  assert.equal(review.inlineComments[0]!.path, "src/foo.ts");
  assert.equal(review.inlineComments[0]!.line, 1);
  assert.match(review.inlineComments[0]!.body, /a valid finding/);
  // Not-an-approval labelling, and the error body names credit exhaustion.
  assert.match(review.summary, /not an approval/i);
  assert.match(review.summary, /openrouter_credits|insufficient credits/);
  assert.equal(review.confidence, "low");
  assert.equal(
    (state as { narrateFailed?: boolean }).narrateFailed,
    true,
    "the merge signal must not rest on a review the narrator did not write",
  );
  // The permanent-402 synthesis logged exactly once, through deps.errlog.
  const guardLogs = deps.calls.errlog.filter((e) => /permanent 402/.test(e.msg));
  assert.equal(guardLogs.length, 1);
  assert.equal(guardLogs[0]!.extra.permanent402, true);
  assert.equal(guardLogs[0]!.extra.findingCount, 1);
});

test("retry uses exponential backoff capped at stageBackoffMaxMs (QUB-91)", async () => {
  // The sleep is recorded so the test can assert on the
  // backoff schedule. The default schedule is base * 2^(n-1):
  // 1000, 2000, 4000, ... capped at stageBackoffMaxMs.
  const sleeps = [];
  const stages = [
    {
      id: "backoff",
      retryable: true,
      gate: async () => ({ ok: true }),
      run: async () => { throw new Error("nope"); },
    },
  ];
  const deps = recordingDeps({
    sleep: async (ms) => { sleeps.push(ms); },
    stageMaxAttempts: 5,
    stageBackoffBaseMs: 1000,
    stageBackoffMaxMs: 4000,
  });
  await assert.rejects(() => runSubWorkflow(stages, { ...fakeCtx }, deps, {}, {}));
  // 4 sleeps between 5 attempts: 1000, 2000, 4000, 4000 (capped).
  assert.deepEqual(sleeps, [1000, 2000, 4000, 4000]);
});

test("every retryable macro stage has a non-throwing first attempt by default (QUB-91)", async () => {
  // Sanity check: the default policy (3 attempts, 1s base,
  // 30s cap) means a transient failure on any retryable
  // macro stage costs at most 1+2+4 = 7s of backoff. The
  // Job's 30-min active deadline is the outer ceiling.
  assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
  assert.equal(DEFAULT_BACKOFF_BASE_MS, 1000);
  assert.equal(DEFAULT_BACKOFF_MAX_MS, 30000);
});

test("each stage declares retryable: true or false (QUB-91)", () => {
  // Pinned by QUB-91. The default-retry policy is "retry on
  // failure"; a stage that opts out (handshake, summary)
  // has a specific reason — auth won't fix itself, parse
  // failure won't fix itself. A future PR that adds a stage
  // must make the choice explicit.
  for (const stage of STAGES) {
    assert.equal(
      typeof stage.retryable,
      "boolean",
      `${stage.id}: retryable must be a boolean`,
    );
  }
  // Handshake (auth) and summary (parse failure) are
  // non-retryable. The others are retryable.
  const byId = Object.fromEntries(STAGES.map((s) => [s.id, s]));
  assert.equal(byId.handshake.retryable, false);
  assert.equal(byId.fetch.retryable, true);
  assert.equal(byId.sniff.retryable, true);
  assert.equal(byId.summary.retryable, false);
  assert.equal(byId.inlines.retryable, true);
  assert.equal(byId.cleanup.retryable, true);
});

// --- BOOP-471: the inlines stage withholds the pre-existing findings' ---

test("the inlines stage does not post a stamped finding's inline, and leaves the review's list intact (BOOP-471)", async () => {
  // The maintainer's 2026-11-03 decision: the demoted finding stays a
  // kept finding, and the benchmark's serialization-as-usual reads the
  // review's inlineComments — so the stage filters the POSTED set only
  // and never mutates state.review.inlineComments. The author reads the
  // labeled pre-existing note in the summary instead of an inline
  // comment at the unchanged line.
  const posted: Array<{ path: string }> = [];
  const octokit = {
    rest: {
      issues: { createComment: async () => ({ data: {} }) },
      pulls: {
        listReviewComments: async () => ({ data: [] }),
        createReviewComment: async (args: { path: string }) => {
          posted.push(args);
          return { data: { id: args.path === "src/b.ts" ? 888 : 777 } };
        },
      },
    },
  };
  const state = {
    octokit,
    review: {
      summary: "## TL;DR\nLooks good.",
      inlineComments: [
        { path: "src/a.ts", line: 10, body: "x", narratorId: "b1" },
        { path: "src/b.ts", line: 4, body: "y", narratorId: "F-2" },
      ],
      confidence: "high",
      telemetry: null,
    },
    findings: [
      {
        id: "B-1",
        expert: "behavior",
        severity: "blocking",
        title: "t",
        body: "b",
        path: "src/a.ts",
        line: 10,
        preExisting: true,
        preExistingReason: "flagged code present at base abc1234",
      },
      {
        id: "F-2",
        expert: "behavior",
        severity: "follow-up",
        title: "t2",
        body: "b2",
        path: "src/b.ts",
        line: 4,
      },
    ],
  } as unknown as State;
  const inlines = STAGES.find((s) => s.id === "inlines");
  assert.ok(inlines);
  const deps = recordingDeps();
  await inlines.run({ ...fakeCtx }, deps, {}, state);
  // Only the kept finding's inline posted.
  assert.deepEqual(posted.map((p) => p.path), ["src/b.ts"]);
  // The stamped finding got no comment id; the kept one did.
  assert.equal(state.findings?.[0]?.postedCommentId, undefined);
  assert.equal(state.findings?.[1]?.postedCommentId, 888);
  // The review's inline list is intact — the benchmark's serializer
  // reads it and must still carry the demoted finding.
  assert.equal((state.review as { inlineComments: unknown[] }).inlineComments.length, 2);
  // The withholding is visible in the run log.
  assert.ok(
    (deps.calls.log as Array<{ stage: string; msg: string }>).some(
      (l) => l.stage === "inlines" && /pre-existing/.test(l.msg),
    ),
  );
});

// --- BOOP-471: the id-less stamp's inline posts, fail open, logged ------

test("an id-less stamped finding's inline posts (fail open) and is logged (BOOP-471)", async () => {
  // PR #835 review sf-idless + round 4: the stamp predicate requires an
  // id, so a stamped finding without one is invisible to the posted-set
  // filter — its inline posts, the pre-BOOP-471 behavior — and the
  // inlines stage logs the skip instead of failing silently. The
  // fixture also carries an ID'D stamped finding so the withhold filter
  // is active (stampedIds.size > 0, not the unconditional passthrough):
  // the id'd inline is withheld while the id-less inline posts, which
  // is the pair of assertions that makes the fail-open observable
  // rather than vacuous (PR #835 review round 4).
  const posted: Array<{ path: string }> = [];
  const octokit = {
    rest: {
      issues: { createComment: async () => ({ data: {} }) },
      pulls: {
        listReviewComments: async () => ({ data: [] }),
        createReviewComment: async (args: { path: string }) => {
          posted.push(args);
          return { data: { id: posted.length } };
        },
      },
    },
  };
  const state = {
    octokit,
    review: {
      summary: "## TL;DR\nLooks good.",
      inlineComments: [
        { path: "src/a.ts", line: 10, body: "x", narratorId: "b1" },
        { path: "src/b.ts", line: 4, body: "y", narratorId: "b2" },
      ],
      confidence: "high",
      telemetry: null,
    },
    findings: [
      // The id'd stamped finding: the withhold filter's active half.
      {
        id: "B-1",
        expert: "behavior",
        severity: "blocking",
        title: "t",
        body: "b",
        path: "src/a.ts",
        line: 10,
        preExisting: true,
        preExistingReason: "flagged code present at base abc1234",
      },
      // The id-less stamped finding: the filter cannot join it (no id),
      // so its inline posts (fail open) and the stage logs the skip.
      {
        id: undefined,
        expert: "behavior",
        severity: "blocking",
        title: "t2",
        body: "b2",
        path: "src/b.ts",
        line: 4,
        preExisting: true,
        preExistingReason: "flagged code present at base abc1234",
      },
    ],
  } as unknown as State;
  const inlines = STAGES.find((s) => s.id === "inlines");
  assert.ok(inlines);
  const deps = recordingDeps();
  await inlines.run({ ...fakeCtx }, deps, {}, state);
  // The id'd stamped finding's inline is withheld; the id-less one
  // posts (fail open).
  assert.deepEqual(posted.map((p) => p.path), ["src/b.ts"]);
  // The fail-open is logged.
  const errs = deps.calls.errlog as Array<{ stage: string; msg: string }>;
  assert.ok(
    errs.some(
      (e) => e.stage === "inlines" && /carries no id/.test(e.msg) && /fail open/.test(e.msg),
    ),
    JSON.stringify(errs),
  );
});
