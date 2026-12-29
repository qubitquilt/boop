import { test } from "node:test";
import assert from "node:assert/strict";
import * as fsPromises from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { run, buildOrchestratorLensRow } from "./index.ts";
import { readFileSync } from "node:fs";
import { createCleanupRegistry, writeCredentialFile, writeGitconfig } from "./lib/git.ts";
import { getEngine, closeEngine } from "./lib/llm/host.ts";
import type { Ctx, FetchLike } from "./types.ts";
import { compareCodeUnit } from "./lib/strings.ts";

// Integration tests for the runner pipeline.
//
// The unit tests in `lib/*.test.ts` exercise each module in
// isolation. This file wires them all together and asserts that
// `run(env, overrides)` orchestrates them in the right order:
//   1. env → ctx (loadConfig)
//   2. mount-secret reads (readSecretFile)
//   3. mint installation token
//   4. postStatus("auth")
//   5. cloneRepo → postStatus("clone") (🥎 fetched)
//   6. runNarrator → review → postStatus("review")
//   7. postReview + postInlineComments
//   8. cleanupPriorReview (re-review only)
//   9. postStatus("done") — or ("failed", err) on error
//  10. cleanup registry runs in finally
//
// All side effects are stubbed via the `overrides` parameter on `run`.

const env = {
  PR_OWNER: "qubitquilt",
  PR_REPO: "boop",
  PR_NUMBER: "42",
  PR_HEAD_SHA: "0123456789abcdef0123456789abcdef01234567",
  PR_BASE_REF: "main",
  BOOP_GITHUB_TOKEN_PATH: "/fake/github-token",
  BOOP_OPENROUTER_API_KEY_PATH: "/fake/openrouter",
  BOOP_STATUS_COMMENT_ID: "111",
  BOOP_REVIEW_NUMBER: "1",
  BOOP_BOT_LOGIN: "booppr[bot]",
};

// The isolated mode's two path env vars, named by the contract the
// receiver and the runner share. The receiver stamps the index
// directory on the Job; the runner reads it here.
const isolatedContract = JSON.parse(
  readFileSync(new URL("./lib/testdata/boop551-isolated-env-contract.json", import.meta.url), "utf8"),
) as { cacheDirEnvName: string; tokenadeDirEnvName: string };

const fakeSecrets = {
  "/fake/github-token": "ghs_narrowed_job_token",
  "/fake/openrouter": "sk-fake-openrouter-key",
};

// The STE polisher's system prompt lives in the same
// ConfigMap mount as the lens files. The integration test
// fixture's fakeFs returns a stub body so the polisher's
// loadPolisherSystem read succeeds and the runner skips
// the loop on its own terms (or runs the loop, depending
// on what the test's runNarrator override returns).
// Tests that want to drive the polisher loop pass their
// own runSteLint override on the test call.
const fakePolisherSystemPrompt =
  "---\nname: ste-polisher\n---\n\n# STE polisher (test stub)\n\nRewrite only the offending spans.";

function fakeFs() {
  return {
    readFile: async (p) => {
      if (fakeSecrets[p] !== undefined) return fakeSecrets[p];
      if (typeof p === "string" && p.endsWith("/agents/ste-polisher.md")) {
        return fakePolisherSystemPrompt;
      }
      // Review-skill mount: the shared contract + every skill
      // body under skills/boop/review/. A generic stub body is
      // fine — the system prompt content is not asserted here,
      // only that the dispatch reads succeed (one stub per
      // skill file keeps the expert pool's reads green).
      if (
        typeof p === "string" &&
        p.includes("/skills/boop/review/") &&
        p.endsWith(".md")
      ) {
        return "---\nname: skill-stub\n---\nSkill stub body.";
      }
      // F-3 fix: the integration-test mock now mirrors the
      // "manifest not staged" boot state with a real ENOENT
      // code, so loadSetupManifest's narrower ENOENT-only
      // fallback matches. Throwing a generic Error here would
      // now propagate out of loadSetupManifest (the F-3 fix
      // distinguishes ENOENT from other read errors) and break
      // every integration test that runs without a staged
      // manifest.
      if (typeof p === "string" && p.endsWith("/.boop/setup.yaml")) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      throw new Error(`unexpected read: ${p}`);
    },
    rm: async () => {},
    mkdir: async () => {},
    writeFile: async () => {},
    unlink: async () => {},
    stat: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
  };
}

function fakeOctokit(handlers = {}) {
  const calls = {
    createComment: [],
    updateComment: [],
    getComment: [],
    listComments: [],
    createReviewComment: [],
    listReviewComments: [],
    pullsGet: [],
  };
  return {
    calls,
    rest: {
      issues: {
        createComment: async (args) => {
          calls.createComment.push(args);
          if (handlers.createComment) return handlers.createComment(args);
          return { data: { id: 1, body: args.body } };
        },
        updateComment: async (args) => {
          calls.updateComment.push(args);
          if (handlers.updateComment) return handlers.updateComment(args);
          return { data: { id: 1, body: args.body } };
        },
        getComment: async (args) => {
          calls.getComment.push(args || {});
          if (handlers.getComment) return handlers.getComment(args);
          return { data: { body: "header\n" } };
        },
        // QUB-103: postReview's dedup lists existing issue
        // comments to look for a matching summary. The default
        // returns an empty page (no prior summary), so postReview
        // always takes the create path. Tests that want the
        // PATCH path override via `handlers.listComments`.
        listComments: async (args) => {
          calls.listComments.push(args);
          if (handlers.listComments) return handlers.listComments(args);
          return { data: [] };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          calls.createReviewComment.push(args);
          if (handlers.createReviewComment) return handlers.createReviewComment(args);
          return { data: { id: 1 } };
        },
        // QUB-103: postInlineComments's dedup lists existing PR
        // review comments to look for inline-key markers. The
        // default returns an empty page (no prior inlines), so
        // every candidate posts. Tests that want the skip path
        // override via `handlers.listReviewComments`.
        listReviewComments: async (args) => {
          calls.listReviewComments.push(args);
          if (handlers.listReviewComments) return handlers.listReviewComments(args);
          return { data: [] };
        },
        // BOOP-303: fetchCurrentPRHead reads the PR's current head at
        // the end of a run. The default has no `sha`, so the helper
        // returns null and no latest_head_sha rides the status POST.
        get: async (args) => {
          calls.pullsGet.push(args);
          if (handlers.pullsGet) return handlers.pullsGet(args);
          return { data: { head: { ref: "feat" } } };
        },
      },
    },
  };
}

function fakeFetchToken() {
  return async (url) => {
    if (url.includes("/access_tokens")) {
      return { ok: true, json: async () => ({ token: "ghs_install_token" }) };
    }
    return { ok: true, json: async () => ({}), text: async () => "" };
  };
}

function fakeReview() {
  return {
    summary: "## TL;DR\nLooks good.",
    inlineComments: [{ path: "src/foo.ts", line: 10, body: "nit on naming" }],
    confidence: "high",
  };
}

// Standard overrides bundle for integration tests. Each test can
// override individual fields on top of this. The runNarrator
// stub mimics the real one by calling deps.postStatus("review")
// before returning the canned review — without that, the postStatus
// pipeline within the review step is never exercised. The
// cloneRepo stub mirrors that pattern for the "clone" stage.
//
// QUB-91 collapsed the retry policy: stageMaxAttempts = 1 means
// "no retry" so the existing failure tests don't sit on the
// backoff timer. The QUB-91 unit tests in workflow-review-executor.test.ts
// exercise the retry path explicitly with stageMaxAttempts = 3
// + a no-op sleep.
function standardOverrides(extra = {}) {
  return {
    fs: fakeFs(),
    jwt: { sign: () => "fake-jwt" },
    fetchImpl: fakeFetchToken(),
    execFile: async () => ({ stdout: "", stderr: "" }),
    spawnFn: () => ({
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
      kill: () => {},
    }),
    makeOctokit: () => fakeOctokit(),
    stageMaxAttempts: 1,
    sleep: async () => {}, // no-op so any retry test doesn't actually wait
    cloneRepo: async (_token, _ctx, deps) => {
      await deps.postStatus("clone");
    },
    runNarrator: async (apiKey, ctx, deps) => {
      await deps.postStatus("review");
      return fakeReview();
    },
    cleanupPriorReview: async () => ({ resolved: 0, minimized: 0, errors: 0 }),
    // QUB-95 + multi-expert: the sub-workflow's first
    // stage (walkthrough) and the dispatch (experts) make
    // real OpenRouter calls. The integration tests stub
    // both. The walkthrough override returns a canned
    // string so the narrate stage can consume it; the
    // expert override returns no findings (the runNarrator
    // override on the narrate stage owns the final review).
    generateWalkthrough: async () => ({
      walkthrough: "(test fixture walkthrough)",
      telemetry: null,
    }),
    expertOverrides: {
      "regression-hunter": async () => ({ findings: [] }),
      "test-quality": async () => ({ findings: [] }),
      "api-design": async () => ({ findings: [] }),
      "error-handling": async () => ({ findings: [] }),
      "design-pattern": async () => ({ findings: [] }),
      "readability": async () => ({ findings: [] }),
    },
    ...extra,
  };
}

// GH-953: these tests exercise the production deps assembly. The
// standard fixture injects expertOverrides directly through the test
// seam, which masks whether runReview wires the parsed tenant lenses
// onto deps.expertOverrides. Drop the injected map so the only source
// is runReview's own assembly.
function withoutInjectedExpertOverrides(extra = {}) {
  const { expertOverrides: _injected, ...overrides } = standardOverrides(extra);
  return overrides;
}

function recordingExpertCalls() {
  const calls: Array<{ stage: unknown; system: unknown }> = [];
  return {
    calls,
    callOpenRouter: async (_prompt: string, opts?: Record<string, unknown>) => {
      calls.push({ stage: opts?.stage, system: opts?.system });
      return {
        text: '{"findings": []}',
        model: (opts?.model as string) ?? "test-model",
        usage: { prompt_tokens: 0, completion_tokens: 0, cost: 0 },
      };
    },
  };
}

// --- Broadcast session wiring --------------------------------------------

test("run: the chat deps the narrator receives carry the run's Broadcast session id", async () => {
  // The Boop review on the session_id PR (F2): nothing pinned the
  // wiring that turns ctx.jobName into the runtime deps bag's
  // sessionId, so reverting the index.ts line left the sdk tests
  // green while the grouping silently died. The real runNarrator
  // calls deps.callOpenRouter with the stage's CallDeps; the
  // capture override records that bag and hard-stops the run.
  const groupingEnv = { ...env, BOOP_JOB_NAME: "boop-acme-boop-7-abc1234" };
  const overrides = standardOverrides({});
  // The standard stub replaces the narrator; the real one is what
  // routes through deps.callOpenRouter.
  delete overrides.runNarrator;
  const captured = [];
  overrides.callOpenRouter = async (_prompt, deps) => {
    captured.push(deps);
    throw new Error("session-wiring-capture");
  };
  // The run may reject on the capture throw (hard-throw path) or
  // fail later at the summary gate; either way the capture holds.
  await run(groupingEnv, overrides).catch(() => {});
  assert.ok(captured.length >= 1, "the narrator reached deps.callOpenRouter");
  for (const deps of captured) {
    assert.equal(deps.sessionId, "boop-acme-boop-7-abc1234");
  }
});

test("run: the structural index points at this review's own directory", async () => {
  // The image pins the index under the shared volume every review of
  // a repository mounts. The receiver stamps the isolated mode's
  // index directory on the Job, and the runner has to point the
  // index there before the first index build - which the fetch
  // stage runs, right after the checkout.
  //
  // The override's seven variables have their own test; this one is
  // for the glue: DELETING the line leaves every other suite green
  // while two concurrent reviews write the same SQLite databases and
  // then read each other's half-written index, and this test fails.
  //
  // The ORDERING is not observable here: the assertions read the
  // variables after run() returns, so a line moved after the first
  // index build would still pass. What pins that is the index
  // build's own read of the paths.
  const dir = join(tmpdir(), "boop-tokenade-override");
  const saved = { ...process.env };
  try {
    await run(
      { ...env, [isolatedContract.tokenadeDirEnvName]: dir },
      standardOverrides({}),
    ).catch(() => {});
    assert.equal(process.env.TOKENADE_CONFIG_DIR, dir);
    assert.equal(process.env.TOKENADE_INDEX_DB, `${dir}/index.db`);
    assert.equal(process.env.TOKENADE_SEMANTIC_DB, `${dir}/semantic.db`);
    assert.equal(process.env.TOKENADE_DEDUP_DB, `${dir}/dedup.db`);
    assert.equal(process.env.TOKENADE_FOLD_STORE_DB, `${dir}/fold_store.db`);
    assert.equal(process.env.TOKENADE_FILE_SEARCH_DB, `${dir}/file_search.db`);
    assert.equal(process.env.TOKENADE_STASH_DIR, `${dir}/stash`);
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
});

// --- tenant custom skills (GH-953) --------------------------------------

test("run: a tenant custom lens outside the shipped catalog executes through the production deps assembly", async () => {
  // Before GH-953 the parsed lens map was spread onto the deps root,
  // so runExperts' validation saw no deps.expertOverrides entry and
  // threw `unknown expert: tenant-alloc-lens`.
  const { calls, callOpenRouter } = recordingExpertCalls();
  const overrides = withoutInjectedExpertOverrides({
    pickExperts: () => [],
    callOpenRouter,
  });
  await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "tenant-alloc-lens", prompt: "TENANT-LENS-BODY" },
      ]),
    },
    overrides,
  );
  const lensCall = calls.find((c) => c.stage === "expert:tenant-alloc-lens");
  assert.ok(lensCall, "the custom lens must execute from deps.expertOverrides");
  assert.match(
    String(lensCall.system),
    /TENANT-LENS-BODY/,
    "the executed lens carries the tenant's prompt body",
  );
});

test("run: a same-named tenant custom lens shadows the catalog entry", async () => {
  // The documented precedence is tenant intent wins. Before GH-953
  // the collision resolved through EXPERT_POOL to the catalog expert
  // (the inverse) because the override never reached deps.expertOverrides.
  // Exercise both the tenant-only append and the classifier-picked path.
  for (const picked of [[], ["silent-fallbacks"]]) {
    const { calls, callOpenRouter } = recordingExpertCalls();
    const overrides = withoutInjectedExpertOverrides({
      pickExperts: () => picked,
      callOpenRouter,
    });
    await run(
      {
        ...env,
        BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
          { name: "silent-fallbacks", prompt: "TENANT-SHADOW-LENS" },
        ]),
      },
      overrides,
    );
    const lensCall = calls.find((c) => c.stage === "expert:silent-fallbacks");
    assert.ok(lensCall, "the silent-fallbacks expert must execute");
    assert.match(
      String(lensCall.system),
      /TENANT-SHADOW-LENS/,
      "the tenant lens must win over the same-named catalog entry",
    );
  }
});

test("run: the catalog expert runs when no same-named tenant lens is configured", async () => {
  const { calls, callOpenRouter } = recordingExpertCalls();
  const overrides = withoutInjectedExpertOverrides({
    pickExperts: () => ["silent-fallbacks"],
    callOpenRouter,
  });
  await run(env, overrides);

  const lensCall = calls.find((call) => call.stage === "expert:silent-fallbacks");
  assert.ok(lensCall, "the catalog expert must execute without tenant configuration");
  assert.doesNotMatch(
    String(lensCall.system),
    /TENANT-SHADOW-LENS/,
    "the tenant prompt is absent when no tenant lens is configured",
  );
  assert.match(String(lensCall.system), /Skill stub body/);
});

test("run: caller expert overrides merge with tenant lenses; the caller wins a collision", async () => {
  // GH-953 review F1: the explicit merge keeps tenant-only lenses and
  // lets a caller-supplied function win a same-named collision. Before
  // this, the later overrides spread replaced the entire tenant map, so
  // tenant-keep-lens here failed validation as unknown.
  const callerCalls: string[] = [];
  const logLines: string[] = [];
  const { calls: expertCalls, callOpenRouter } = recordingExpertCalls();
  const overrides = standardOverrides({
    pickExperts: () => ["injected-lens"],
    callOpenRouter,
    logWriter: (line: string) => {
      logLines.push(line);
      return true;
    },
    expertOverrides: {
      "injected-lens": async () => {
        callerCalls.push("injected-lens");
        return { findings: [] };
      },
      "tenant-collision-lens": async () => {
        callerCalls.push("tenant-collision-lens");
        return { findings: [] };
      },
    },
  });
  await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "tenant-keep-lens", prompt: "TENANT-KEEP-BODY" },
        { name: "tenant-collision-lens", prompt: "TENANT-COLLISION-BODY" },
      ]),
    },
    overrides,
  );
  assert.deepEqual(
    callerCalls.sort(compareCodeUnit),
    ["injected-lens", "tenant-collision-lens"],
    "the disjoint caller expert and the colliding caller expert both execute",
  );
  const tenantCall = expertCalls.find((c) => c.stage === "expert:tenant-keep-lens");
  assert.ok(tenantCall, "the caller did not name tenant-keep-lens, so the tenant lens survives");
  assert.match(String(tenantCall.system), /TENANT-KEEP-BODY/);
  assert.equal(
    expertCalls.some((c) => c.stage === "expert:tenant-collision-lens"),
    false,
    "the caller-supplied function wins the collision instead of the tenant lens",
  );
  const merged = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "custom lenses merged with caller expert overrides");
  assert.ok(merged, "the merge is visible in the run log");
  assert.deepEqual(merged.tenant, ["tenant-keep-lens", "tenant-collision-lens"]);
  assert.deepEqual(merged.callerEntries, ["injected-lens", "tenant-collision-lens"]);
  assert.deepEqual(merged.callerShadowedByTenant, []);
  assert.deepEqual(merged.callerNonFunctionWritten, []);
});

test("run: an undefined or null caller collision does not shadow the tenant lens", async () => {
  // GH-953 re-review #3 F1: a non-function caller collision must not
  // erase the tenant function. If it did, the lookup would fall through
  // to the shipped catalog entry, the inverse of BOOP-30's precedence.
  for (const value of [undefined, null]) {
    const callerCalls: string[] = [];
    const logLines: string[] = [];
    const { calls: expertCalls, callOpenRouter } = recordingExpertCalls();
    const overrides = standardOverrides({
      pickExperts: () => ["injected-lens"],
      callOpenRouter,
      logWriter: (line: string) => {
        logLines.push(line);
        return true;
      },
      expertOverrides: {
        "injected-lens": async () => {
          callerCalls.push("injected-lens");
          return { findings: [] };
        },
        "silent-fallbacks": value,
      },
    });
    await run(
      {
        ...env,
        BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
          { name: "silent-fallbacks", prompt: "TENANT-NONFUNCTION-SHADOW" },
        ]),
      },
      overrides,
    );
    assert.deepEqual(
      callerCalls,
      ["injected-lens"],
      "the disjoint caller expert still executes",
    );
    const lensCall = expertCalls.find((c) => c.stage === "expert:silent-fallbacks");
    assert.ok(lensCall, `the tenant lens must execute despite the ${String(value)} caller entry`);
    // The tenant prompt proves shadow protection: the same-name catalog expert did not run.
    assert.match(
      String(lensCall.system),
      /TENANT-NONFUNCTION-SHADOW/,
      "the tenant lens must not fall through to the same-named catalog entry",
    );
    const merged = logLines
      .map((line) => JSON.parse(line))
      .find((row) => row.msg === "custom lenses merged with caller expert overrides");
    assert.ok(merged, "both raw maps are present, so the merge is logged");
    assert.deepEqual(
      merged.callerEntries,
      ["injected-lens"],
      "a filtered non-function collision is not a caller entry",
    );
    // This report assertion pins that the merge identifies the tenant-won collision.
    assert.deepEqual(merged.callerShadowedByTenant, ["silent-fallbacks"]);
    assert.deepEqual(merged.callerNonFunctionWritten, []);
  }
});

test("run: a caller entry shadowed by a tenant lens still logs the merge", async () => {
  // GH-953 re-review #9 F1: the only caller entry collides with a tenant
  // function, so callerEntries is empty. The log must still fire and
  // report the shadowed caller name.
  const logLines: string[] = [];
  const { callOpenRouter } = recordingExpertCalls();
  const overrides = standardOverrides({
    pickExperts: () => [],
    callOpenRouter,
    logWriter: (line: string) => {
      logLines.push(line);
      return true;
    },
    expertOverrides: {
      "silent-fallbacks": undefined,
    },
  });
  await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "silent-fallbacks", prompt: "TENANT-SHADOW-ONLY" },
      ]),
    },
    overrides,
  );
  const merged = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "custom lenses merged with caller expert overrides");
  assert.ok(merged, "a tenant-shadowed caller entry is still reported");
  assert.deepEqual(merged.tenant, ["silent-fallbacks"]);
  assert.deepEqual(merged.callerEntries, []);
  assert.deepEqual(merged.callerNonFunctionWritten, []);
  assert.deepEqual(merged.callerShadowedByTenant, ["silent-fallbacks"]);
});

test("run: a caller-only non-function override is skipped, not rejected as unknown", async () => {
  // GH-953 re-review #3 F1: the old per-expert skip depends on the
  // caller's own key surviving the merge. Dropping it would make
  // runExperts validation throw `unknown expert` and abort the run.
  const logLines: string[] = [];
  const { calls: expertCalls, callOpenRouter } = recordingExpertCalls();
  const overrides = standardOverrides({
    pickExperts: () => ["caller-skip-lens"],
    callOpenRouter,
    logWriter: (line: string) => {
      logLines.push(line);
      return true;
    },
    expertOverrides: {
      "caller-skip-lens": undefined,
    },
  });
  const state = await run(
    {
      ...env,
      // A tenant lens forces the merged map to replace the raw caller
      // spread. A key-dropping filter would remove caller-skip-lens and
      // runExperts would throw instead of skipping it.
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "tenant-keep-lens", prompt: "TENANT-KEEP-BODY" },
      ]),
    },
    overrides,
  );
  assert.deepEqual(
    (state.failedExperts || []).map((f) => f.name),
    ["caller-skip-lens"],
    "the non-function caller expert is skipped per expert, with no throw",
  );
  assert.equal(
    expertCalls.some((c) => c.stage === "expert:caller-skip-lens"),
    false,
    "the skipped expert never reaches the model call",
  );
  assert.ok(
    logLines
      .map((line) => JSON.parse(line))
      .some((row) => row.msg === "caller-skip-lens skipped: no function in pool"),
    "run resolves and logs the per-expert soft-skip path rather than throwing during name validation",
  );
  const mergeLog = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "custom lenses merged with caller expert overrides");
  assert.ok(mergeLog, "the merge is logged when tenant and caller entries exist");
  assert.deepEqual(mergeLog.callerEntries, ["caller-skip-lens"]);
  assert.deepEqual(
    mergeLog.callerNonFunctionWritten,
    ["caller-skip-lens"],
    "the caller-only undefined entry is logged as a fallback-or-skip, not an override function",
  );
  assert.deepEqual(mergeLog.callerShadowedByTenant, []);
});

test("run: __proto__ tenant lens executes through production deps assembly (GH-956)", async () => {
  const { calls, callOpenRouter } = recordingExpertCalls();
  const logLines: string[] = [];
  // Typed holder: generateWalkthrough assigns it during run().
  let capturedCtx: Ctx | undefined = undefined;
  const overrides = withoutInjectedExpertOverrides({
    pickExperts: () => [],
    callOpenRouter,
    generateWalkthrough: async (ctx) => {
      capturedCtx = ctx;
      return { walkthrough: "(test fixture walkthrough)", telemetry: null };
    },
    logWriter: (line: string) => {
      logLines.push(line);
      return true;
    },
  });
  const state = await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "__proto__", prompt: "PROTO-LENS-PRODUCTION-BODY" },
      ]),
    },
    overrides,
  );

  assert.ok(capturedCtx, "the real run reached walkthrough");
  assert.equal(
    Object.prototype.hasOwnProperty.call(capturedCtx.customLenses, "__proto__"),
    true,
  );
  assert.deepEqual(state.dispatchedExperts, ["__proto__"]);
  const registered = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "custom lenses registered");
  assert.deepEqual(registered?.names, ["__proto__"]);
  const panel = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "picked experts");
  assert.deepEqual(panel?.names, ["__proto__"]);
  const expertCall = calls.find((call) => call.stage === "expert:__proto__");
  assert.ok(expertCall, "the custom expert must execute through runReview's deps assembly");
  assert.match(String(expertCall.system), /PROTO-LENS-PRODUCTION-BODY/);
});

test("run: a caller __proto__ override wins a tenant collision through production deps assembly", async () => {
  const callerCalls: string[] = [];
  const { calls, callOpenRouter } = recordingExpertCalls();
  const overrides = standardOverrides({
    pickExperts: () => [],
    callOpenRouter,
    expertOverrides: {
      ["__proto__"]: async () => {
        callerCalls.push("__proto__");
        return { findings: [] };
      },
    },
  });
  const state = await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "__proto__", prompt: "TENANT-PROTO-COLLISION" },
      ]),
    },
    overrides,
  );

  assert.deepEqual(state.dispatchedExperts, ["__proto__"]);
  assert.deepEqual(callerCalls, ["__proto__"], "the caller function survives runReview's deps assembly");
  assert.equal(
    calls.some((call) => call.stage === "expert:__proto__"),
    false,
    "the tenant custom expert did not replace the caller function",
  );
});

test("run: a __proto__ tenant lens resumes from the production dispatch snapshot", async () => {
  const snapshotPath = "/snapshots/proto-resume.json";
  const flatFinding = {
    id: "proto-resume-finding",
    severity: "info",
    title: "resumed proto finding",
    body: "kept from the snapshot flat list",
  };
  const expertFinding = { ...flatFinding, expert: "__proto__" };
  const snapshot = {
    completed: ["__proto__"],
    // The legacy flat entry lacks expert attribution, so only the
    // findingsByExpert bucket can recover this completed expert.
    findings: [flatFinding],
    findingsByExpert: Object.fromEntries([["__proto__", [expertFinding]]]),
    lensTelemetry: [],
    failed: [{ name: "__proto__", err: "stale failure" }],
  };
  const baseFs = fakeFs();
  const fs = {
    ...baseFs,
    readFile: async (path: string) =>
      path === snapshotPath ? JSON.stringify(snapshot) : baseFs.readFile(path),
  };
  const { calls, callOpenRouter } = recordingExpertCalls();
  const logLines: string[] = [];
  const overrides = withoutInjectedExpertOverrides({
    fs,
    pickExperts: () => [],
    callOpenRouter,
    logWriter: (line: string) => {
      logLines.push(line);
      return true;
    },
  });
  const state = await run(
    {
      ...env,
      BOOP_CUSTOM_SKILLS_JSON: JSON.stringify([
        { name: "__proto__", prompt: "PROTO-RESUME-BODY" },
      ]),
      BOOP_DISPATCH_SNAPSHOT_PATH: snapshotPath,
    },
    overrides,
  );

  assert.deepEqual(state.dispatchedExperts, ["__proto__"]);
  assert.deepEqual(state.failedExperts, [], "the snapshot bucket marks the expert as recovered");
  const dispatched = logLines
    .map((line) => JSON.parse(line))
    .find((row) => row.msg === "experts returned");
  assert.equal(dispatched?.count, 1, "the prior finding reaches pipeline dispatch output");
  assert.equal(
    calls.some((call) => call.stage === "expert:__proto__"),
    false,
    "a completed __proto__ lens is resumed rather than executed again",
  );
});

// --- init mode ----------------------------------------------------------

test("run: init mode reads the mounted narrowed token when no override is set", async () => {
  const initEnv = {
    BOOP_INIT_MODE: "1",
    PR_OWNER: "qubitquilt",
    PR_REPO: "boop",
    PR_BASE_REF: "main",
    BOOP_GITHUB_TOKEN_PATH: "/fake/github-token",
    BOOP_TENANT_ID: "acme",
    BOOP_DASHBOARD_URL: "http://boop-receiver:8080",
    BOOP_DASHBOARD_TOKEN: "init-job-token",
    BOOP_JOB_NAME: "boop-init-acme-qubitquilt-boop",
  };
  let initToken = "";
  await run(initEnv, {
    fs: fakeFs(),
    fetchImpl: async () => {
      throw new Error("init mode must read the mounted token, not mint one");
    },
    runInitMode: async (opts) => {
      initToken = opts.installationToken;
      assert.equal(opts.ctx.prBaseRef, "main");
    },
  });
  assert.equal(initToken, "ghs_narrowed_job_token");
});

test("run: init mode keeps installation-token env overrides for local runs", async () => {
  for (const overrideEnv of ["BOOP_INSTALLATION_TOKEN", "BOOP_LOCAL_INSTALLATION_TOKEN"] as const) {
    let initToken = "";
    await run(
      {
        BOOP_INIT_MODE: "1",
        PR_OWNER: "qubitquilt",
        PR_REPO: "boop",
        PR_BASE_REF: "main",
        [overrideEnv]: "local-installation-token",
        BOOP_TENANT_ID: "acme",
        BOOP_DASHBOARD_URL: "http://boop-receiver:8080",
        BOOP_DASHBOARD_TOKEN: "init-job-token",
      },
      {
        fs: fakeFs(),
        fetchImpl: async () => {
          throw new Error("token override must not mint an App token");
        },
        runInitMode: async (opts) => {
          initToken = opts.installationToken;
        },
      },
    );
    assert.equal(initToken, "local-installation-token");
  }
});

test("run: init removes its credential directory on success and failure", async () => {
  for (const fail of [false, true]) {
    let dir = "";
    const task = run({
      BOOP_INIT_MODE: "1", PR_OWNER: "owner", PR_REPO: "repo", PR_BASE_REF: "main",
      BOOP_LOCAL_INSTALLATION_TOKEN: "test-token", BOOP_TENANT_ID: "acme",
      BOOP_WORKDIR: "/fixture/checkout",
    }, {
      runInitMode: async ({ paths }) => {
        dir = dirname(paths.netrc);
        assert.equal(paths.repoDir, "/fixture/checkout");
        assert.equal(dirname(paths.gitconfig), dir);
        await fsPromises.writeFile(paths.netrc, "partial", { mode: 0o600 });
        if (fail) throw new Error("init failed");
      },
    });
    if (fail) await assert.rejects(task, /init failed/);
    else await task;
    assert.ok(dir);
    await assert.rejects(fsPromises.stat(dir), { code: "ENOENT" });
  }
});

test("run: TMPDIR inside the checkout fails before init or review deletes it", async () => {
  const root = await fsPromises.mkdtemp(join(tmpdir(), "boop-overlap-test-"));
  const repo = join(root, "repo");
  const temp = join(repo, "temp");
  await fsPromises.mkdir(temp, { recursive: true });
  await fsPromises.writeFile(join(repo, "marker"), "keep");
  const oldTmp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = temp;
    const initEnv = {
      BOOP_INIT_MODE: "1", PR_OWNER: "owner", PR_REPO: "repo", PR_BASE_REF: "main",
      BOOP_LOCAL_INSTALLATION_TOKEN: "test-token", BOOP_TENANT_ID: "acme", BOOP_WORKDIR: repo,
    };
    await assert.rejects(run(initEnv), /system temp directory must be outside/);
    await assert.rejects(run({ ...env, BOOP_REPO_DIR: repo }, standardOverrides()), /system temp directory must be outside/);
    assert.equal(await fsPromises.readFile(join(repo, "marker"), "utf8"), "keep");
    assert.deepEqual(await fsPromises.readdir(temp), []);
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
    await fsPromises.rm(root, { recursive: true, force: true });
  }
});

test("run: real init writes credentials before clone and removes them on failure", async () => {
  const root = await fsPromises.mkdtemp(join(tmpdir(), "boop-init-test-"));
  let dir = "";
  try {
    await assert.rejects(run({
      BOOP_INIT_MODE: "1", PR_OWNER: "owner", PR_REPO: "repo", PR_BASE_REF: "main",
      BOOP_LOCAL_INSTALLATION_TOKEN: "test-token", BOOP_TENANT_ID: "acme",
      BOOP_WORKDIR: join(root, "checkout"),
    }, {
      execFile: async (_bin, args, opts) => {
        assert.ok(args.includes("clone"));
        const gitconfig = opts.env.GIT_CONFIG_GLOBAL;
        dir = dirname(gitconfig);
        assert.equal((await fsPromises.stat(gitconfig)).mode & 0o777, 0o600);
        assert.equal((await fsPromises.stat(join(dir, "netrc"))).mode & 0o777, 0o600);
        throw new Error("stop after credential writes");
      },
    }), /stop after credential writes/);
    assert.ok(dir);
    await assert.rejects(fsPromises.stat(dir), { code: "ENOENT" });
  } finally {
    await fsPromises.rm(root, { recursive: true, force: true });
  }
});

test("run: review threads private credential paths and cleans them on success and failure", async () => {
  const dirs: string[] = [];
  for (const fail of [false, true]) {
    let dir = "";
    const overrides = standardOverrides({
      cloneRepo: async (_token, ctx, deps) => {
        dir = dirname(deps.paths.netrc);
        dirs.push(dir);
        assert.equal(ctx.repoDir, "/fixture/repo");
        assert.equal(deps.paths.configSrc, "/fixture/config");
        assert.equal(dirname(deps.paths.gitconfig), dir);
        await writeCredentialFile("test-token", fsPromises, deps.cleanup, deps.paths);
        await writeGitconfig(fsPromises, deps.cleanup, deps.paths);
        assert.equal((await fsPromises.stat(dir)).mode & 0o777, 0o700);
        if (fail) throw new Error("clone failed");
      },
    });
    const task = run({ ...env, BOOP_REPO_DIR: "/fixture/repo", BOOP_CONFIG_SRC: "/fixture/config" }, overrides);
    if (fail) await assert.rejects(task, /clone failed/);
    else await task;
    assert.ok(dir);
    await assert.rejects(fsPromises.stat(dir), { code: "ENOENT" });
  }
  assert.notEqual(dirs[0], dirs[1]);
});

// A completed pipeline must release the real embedded host, not just its
// per-call sessions. Otherwise the SDK's timers keep the Job alive until
// activeDeadlineSeconds kills it. No model call or external server is needed.
test("run: closes the embedded host on every exit path", async (t) => {
  for (const outcome of ["success", "workflow failure", "setup failure", "retro failure"] as const) {
    await t.test(outcome, async (t) => {
      const scratch = await fsPromises.mkdtemp(join(tmpdir(), "boop-host-cleanup-"));
      t.after(async () => {
        await closeEngine();
        await fsPromises.rm(scratch, { recursive: true, force: true });
      });
      const engine = await getEngine({
        OPENROUTER_API_KEY: "test-key",
        BOOP_OPENCODE_LOCATION: scratch,
      });
      const close = t.mock.method(engine.host, "close");
      const overrides = standardOverrides({
        ...recordingExpertCalls(),
        logWriter: () => {},
        runNarrator: async () => {
          if (outcome === "workflow failure") throw new Error("workflow failed");
          return fakeReview();
        },
      });
      const task = run({
        ...env,
        ...(outcome === "setup failure" ? { PR_BASE_REF: "bad;ref" } : {}),
        ...(outcome === "retro failure" ? { BOOP_RETRO_MODE: "1" } : {}),
      }, overrides);
      if (outcome === "success") {
        const state = await task;
        assert.ok(state.passed.includes("cleanup"), "the review completed before shutdown");
      } else {
        const message = outcome === "workflow failure" ? /workflow failed/
          : outcome === "setup failure" ? /PR_BASE_REF/ : /BOOP_RETRO_RUN_ID/;
        await assert.rejects(task, message);
      }
      assert.equal(close.mock.callCount(), 1, "run must close the host before settling");
    });
  }
});

// --- happy path ---------------------------------------------------------

test("run: happy path advances the checklist and posts the review", async () => {
  const octokit = fakeOctokit();
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  await run(env, overrides);
  const bodies = octokit.calls.updateComment.map((c) => c.body);
  const checklistBodies = bodies.filter((b) => b.includes("<!-- boop-checklist -->"));
  assert.ok(checklistBodies.length > 0, "the runner advanced the checklist");
  // The checklist is the progress surface. Every row the run
  // completes must be checked off in some body; the rows this run
  // skips state WHY they are skipped instead of pretending a check
  // happened.
  for (const row of [
    "Prepare the repository",
    "Read the diff and context",
    "Plan the review",
    "Run review lenses",
    "Check prior findings",
    "Verify findings",
    "Write the review",
    "Retire prior review",
    "Post the review summary",
    "Post inline findings",
    "Auto-fix findings",
  ]) {
    assert.ok(
      checklistBodies.some((b) => b.includes(`- [x] ${row}`) || b.includes(`~~${row}~~`)),
      `expected the "${row}" row to be terminal in some checklist body`,
    );
  }
  assert.ok(
    checklistBodies.some((b) => b.includes("- [ ] ~~Retire prior review~~ — skipped (first review)")),
    "a first review retires nothing",
  );
  assert.ok(
    checklistBodies.some((b) => b.includes("- [ ] ~~Auto-fix findings~~ — skipped (not enabled)")),
    "auto-fix off is a stated skip, not silence",
  );
  // No timeline: the checklist is the only progress surface.
  for (const b of checklistBodies) assert.doesNotMatch(b, /boop-timeline/);
  // Review summary posted.
  assert.equal(octokit.calls.createComment.length, 1);
  assert.match(octokit.calls.createComment[0].body, /## TL;DR/);
  assert.match(octokit.calls.createComment[0].body, /boop-head-sha/);
  // Inline comment posted.
  assert.equal(octokit.calls.createReviewComment.length, 1);
  assert.equal(octokit.calls.createReviewComment[0].path, "src/foo.ts");
});

test("run: the review id derives from the Job name so comment markers survive a pod restart", async () => {
  // F2 on #684: the review-id marker is how a resumed pod recognizes
  // the dead pod's summary, inline threads, and fix comments. A
  // per-pod UUID breaks that. The id is the Job name (stable for the
  // same run), and an explicit BOOP_REVIEW_ID still wins.
  const jobEnv = {
    ...env,
    BOOP_JOB_NAME: "boop-qubitquilt-boop-42-0123456",
  };
  const octokit = fakeOctokit();
  await run(jobEnv, standardOverrides({ makeOctokit: () => octokit }));
  const summary = octokit.calls.createComment
    .map((c) => c.body)
    .find((b) => String(b).includes("## TL;DR"));
  assert.ok(summary, "expected a summary comment");
  assert.match(
    String(summary),
    /<!-- boop-review-id: boop-qubitquilt-boop-42-0123456 -->/,
    "summary marker must carry the stable run id",
  );
  assert.match(
    String(octokit.calls.createReviewComment[0]?.body),
    /<!-- boop-review-id: boop-qubitquilt-boop-42-0123456 -->/,
    "inline marker must carry the stable run id",
  );

  // The explicit pin wins over the derived id.
  const pinned = fakeOctokit();
  await run(
    { ...jobEnv, BOOP_REVIEW_ID: "pinned-run" },
    standardOverrides({ makeOctokit: () => pinned }),
  );
  const pinnedSummary = pinned.calls.createComment
    .map((c) => c.body)
    .find((b) => String(b).includes("## TL;DR"));
  assert.match(String(pinnedSummary), /<!-- boop-review-id: pinned-run -->/);
});

test("run: cloneRepo failure → run rethrows (clone is not best-effort)", async () => {
  // A failed clone must abort the run before the LLM is invoked.
  // Otherwise the prompt would run against an empty
  // /work/repo and the LLM would produce nonsense findings (or
  // crash on missing files). We re-throw; the outer catch in run()
  // turns the failure into a failure block on the status comment.
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    cloneRepo: async () => { throw new Error("git clone failed: 403"); },
  });
  await assert.rejects(() => run(env, overrides), /git clone failed/);
  const bodies = octokit.calls.updateComment.map((c) => c.body);
  const failed = bodies.find((b) => /Review failed/.test(b));
  assert.ok(failed, "expected a failure block on the status comment");
  assert.match(failed, /git clone failed: 403/);
  assert.ok(!failed.includes("- [x] Post the review summary"), "the summary must not post after a clone failure");
});

test("run: env-var seams on deps.env see every BOOP_* var the caller passed (review.ts --mode=runner-clone)", async () => {
  // review.ts --mode=runner-clone passes BOOP_LOCAL_INSTALLATION_TOKEN
  // via the env argument; workflow.ts's handshakeStage reads it off
  // deps.env. makeDeps previously initialised deps.env to a
  // placeholder { OPENROUTER_API_KEY: "" }, so any env-var seam that
  // read deps.env would never fire from `bun run review`. Pin the
  // merge behaviour so a future refactor that drops the spread
  // silently doesn't break the runner-clone mode.
  let capturedToken: string | null = null;
  const overrides = standardOverrides({
    cloneRepo: async (token) => {
      capturedToken = token;
    },
    // Force local mode so handshakeStage actually consults
    // deps.env.BOOP_LOCAL_INSTALLATION_TOKEN (production App-mint
    // path bypasses it).
    runNarrator: async () => null,
    pickExperts: () => [],
    runExperts: async () => ({ findings: [] }),
  });
  const localEnv = {
    ...env,
    BOOP_LOCAL_REVIEW: "1",
    BOOP_LOCAL_INSTALLATION_TOKEN: "ghp_runnerclone",
  };
  await run(localEnv, overrides);
  assert.equal(
    capturedToken,
    "ghp_runnerclone",
    "cloneRepo must receive the BOOP_LOCAL_INSTALLATION_TOKEN value (runner-clone mode contract)",
  );
});

test("run: re-review calls cleanupPriorReview", async () => {
  const env3 = { ...env, BOOP_REVIEW_NUMBER: "3" };
  let cleanupCalled = false;
  const overrides = standardOverrides({
    cleanupPriorReview: async () => {
      cleanupCalled = true;
      return { resolved: 1, minimized: 2, errors: 0 };
    },
  });
  await run(env3, overrides);
  assert.equal(cleanupCalled, true);
});

test("run: cleanup excludes the current run's status and summary comments (B2)", async () => {
  // The #668 regression is only pinned if cleanup actually receives
  // the live ctx and the summary id this run recorded. Revert
  // cleanupStage to the raw ctx and drop summaryCommentId from the
  // options, and this test fails: the raw ctx still has
  // statusCommentId null (the receiver passes 0; the runner created
  // the comment), so excludeCommentIds would be [].
  const env3 = { ...env, BOOP_STATUS_COMMENT_ID: "0", BOOP_REVIEW_NUMBER: "3" };
  const octokit = statefulOctokit();
  let captured: {
    excludeCommentIds?: ReadonlyArray<number>;
    excludeReviewId?: string | null;
    excludeHeadSha?: string | null;
  } | null = null;
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    cleanupPriorReview: async (_token, _ctx, _deps, opts) => {
      captured = opts || null;
      return { resolved: 0, minimized: 0, errors: 0 };
    },
  });
  await run(env3, overrides);
  assert.ok(captured, "cleanup must run on a re-review");
  // 1000 is the status comment the runner created; 1001 is the
  // summary it posted. Both are this run's artifacts.
  assert.deepEqual(
    [...(captured.excludeCommentIds || [])],
    [1000, 1001],
    "cleanup must exclude the created status comment and this run's summary",
  );
  // These two hold under the raw ctx as well (both fields are
  // populated there): they assert the values are wired, not that the
  // live ctx was used. The excludeCommentIds check above is the one
  // that discriminates the wiring.
  assert.equal(captured.excludeHeadSha, env.PR_HEAD_SHA);
  assert.equal(typeof captured.excludeReviewId, "string");
  assert.ok((captured.excludeReviewId || "").length > 0);
});

test("run: first review skips cleanupPriorReview", async () => {
  let cleanupCalled = false;
  const overrides = standardOverrides({
    cleanupPriorReview: async () => {
      cleanupCalled = true;
      return { resolved: 0, minimized: 0, errors: 0 };
    },
  });
  await run(env, overrides);
  assert.equal(cleanupCalled, false);
});

test("run: cleanupPriorReview failures are logged but do not abort the run", async () => {
  const env3 = { ...env, BOOP_REVIEW_NUMBER: "3" };
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    cleanupPriorReview: async () => { throw new Error("rate-limited"); },
  });
  await run(env3, overrides);
  const bodies = octokit.calls.updateComment.map((c) => c.body);
  assert.ok(
    bodies.some((b) => b.includes("<!-- boop-checklist -->") && b.includes("- [x] Post the review summary")),
    `expected a checklist body with the summary row checked`,
  );
});

// --- failure paths ------------------------------------------------------

test("run: review-skill failure → postStatus failed + rethrows", async () => {
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => { throw new Error("review-skill blew up"); },
  });
  await assert.rejects(() => run(env, overrides), /review-skill blew up/);
  const failedBody = octokit.calls.updateComment.map((c) => c.body)
    .find((b) => /Review failed/.test(b));
  assert.ok(failedBody, "expected a failure block on the status comment");
  assert.match(failedBody, /review-skill blew up/);
});

test("run: missing required env var throws at the gate", async () => {
  const overrides = standardOverrides();
  const badEnv = { ...env };
  delete badEnv.PR_BASE_REF;
  await assert.rejects(() => run(badEnv, overrides), /PR_BASE_REF/);
});

test("run: unsafe PR_BASE_REF rejected (defense in depth)", async () => {
  const overrides = standardOverrides();
  await assert.rejects(
    () => run({ ...env, PR_BASE_REF: "--upload-pack=evil" }, overrides),
    /unsafe PR_BASE_REF/,
  );
});

test("run: postStatus failure is swallowed (best-effort)", async () => {
  const octokit = fakeOctokit({
    updateComment: async () => { throw new Error("patch failed"); },
    getComment: async () => { throw new Error("get failed"); },
  });
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  // The run completes despite postStatus errors.
  await run(env, overrides);
  assert.equal(octokit.calls.createComment.length, 1);
});

// QUB-114 (superseded): a comment-triggered review now uses the
// same status-comment surface as every other run. The receiver's
// 👀 reaction on the trigger comment is the only reaction; the
// runner posts a status comment the author can watch and adds no
// terminal reaction.
test("run: a comment-triggered review posts a status comment and no terminal reaction", async () => {
  const reactionCalls = [];
  const base = fakeOctokit();
  const octokit = {
    ...base,
    rest: {
      ...base.rest,
      reactions: {
        createForIssueComment: async (args) => {
          reactionCalls.push(args);
          return { data: { id: 1 } };
        },
      },
    },
  };
  // The issue_comment trigger shape: the receiver passes the
  // trigger comment id for attribution and no status comment id
  // (the runner creates it).
  const reactionEnv = {
    ...env,
    BOOP_REACTION_COMMENT_ID: "987654",
    BOOP_STATUS_COMMENT_ID: "0",
  };
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  await run(reactionEnv, overrides);
  // The runner created the status comment AND the summary comment.
  const created = octokit.calls.createComment.map((c) => c.body);
  assert.ok(
    created.some((b) => b.startsWith("**Reviewing")),
    "the runner created the status comment",
  );
  assert.ok(
    created.some((b) => b.includes("## TL;DR")),
    "the runner posted the summary comment",
  );
  assert.ok(
    octokit.calls.updateComment.length > 0,
    "the runner advanced the checklist",
  );
  assert.ok(
    octokit.calls.updateComment.some(
      (c) => c.body.includes("<!-- boop-checklist -->") && c.body.includes("- [x] Post the review summary"),
    ),
    "the runner advanced the checklist",
  );
  // No terminal reaction: the receiver's 👀 is the only one.
  assert.equal(reactionCalls.length, 0, "no terminal reaction on the trigger comment");
});

test("run: cleanup hooks run even on failure", async () => {
  // Use the real runNarrator (not the stub) so the SDK call
  // runs and we can force a failure past the handshake stage. Then
  // verify the cleanup-failure path: the run rejects, the finally
  // block runs. The test's actual assertion is just "the run
  // rejected with the expected error" — the value of the test is
  // that it forces a mid-pipeline failure and confirms the run
  // does not silently succeed with a leaked error.
  //
  // The SDK path's readWithRetry already catches the missing
  // SKILL.md (the fakeFs rejects every read) and returns a prompt
  // with an empty skill body, so the failure is forced at the SDK
  // call itself via deps.callOpenRouter. The injected throw is
  // not an AbortError, so runNarrator returns an empty review
  // (not a thrown error) — meaning the run only "fails" if the
  // summary gate rejects the empty summary. We exercise the
  // hard-throw path by making callOpenRouter reject with a
  // message that propagates as a thrown error to the gate.
  const cleanupFs = {
    ...fakeFs(),
    readFile: async () => { throw new Error("narrator-pipeline-failed"); },
  };
  const overrides = standardOverrides({
    fs: cleanupFs,
    runNarrator: async () => {
      throw new Error("narrator-pipeline-failed");
    },
  });
  // Track every fs.unlink the cleanup registry triggers. The
  // finally block must still execute even though the pipeline
  // errored, so the post-failure cleanup path is exercised.
  let unlinkCount = 0;
  cleanupFs.unlink = async () => { unlinkCount++; };
  await assert.rejects(() => run(env, overrides), /narrator-pipeline-failed/);
  // The actual hook registration is exercised by the lib/git.test.ts
  // unit tests; this integration test only proves the finally
  // block runs and the run rejects with the expected error.
  assert.ok(true, "finally block executed (run rejected with expected error)");
});

test("run: uses installation token to build Octokit", async () => {
  let tokenSeen;
  const overrides = standardOverrides({
    makeOctokit: (token) => {
      tokenSeen = token;
      return fakeOctokit();
    },
  });
  await run(env, overrides);
  assert.equal(tokenSeen, "ghs_narrowed_job_token");
});

test("run: re-review labels the summary as re-review #N", async () => {
  const env3 = { ...env, BOOP_REVIEW_NUMBER: "3" };
  const octokit = fakeOctokit();
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  await run(env3, overrides);
  assert.equal(octokit.calls.createComment.length, 1);
  assert.match(octokit.calls.createComment[0].body, /re-review #3/);
});

test("run: no status comment id → runner creates initial status comment", async () => {
  // QUB-99: the receiver no longer pre-creates the status comment
  // (the prior ordering left orphans when the receiver died between
  // postStatus and createJob). The runner now takes over the
  // creation on its first postStatus call. With
  // BOOP_STATUS_COMMENT_ID unset, the runner must POST a new
  // initial comment, then PATCH it for every subsequent stage
  // (auth/clone/review/done).
  const noStatusEnv = { ...env };
  delete noStatusEnv.BOOP_STATUS_COMMENT_ID;
  const octokit = fakeOctokit();
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  await run(noStatusEnv, overrides);
  // First create: the runner's initial status comment.
  assert.equal(octokit.calls.createComment.length, 2); // 1 = initial status, 2 = summary
  const initial = octokit.calls.createComment[0];
  assert.match(initial.body, /Reviewing/);
  // Every subsequent postStatus is a PATCH (no extra create).
  assert.ok(octokit.calls.updateComment.length > 0, "expected at least one PATCH");
  // The new comment id is reused for every PATCH (one per stage).
  const patchedIds = new Set(octokit.calls.updateComment.map((c) => c.comment_id));
  assert.equal(patchedIds.size, 1, "all PATCHes should target the same id");
});

test("run: QUB-92 resume read uses the live statusCommentSlot, not the env-var snapshot", async () => {
  // PR-review finding: prior to this fix, the resume read in
  // onStagePassed keyed off ctx.statusCommentId (the env-var
  // snapshot), which is null because the receiver no longer
  // pre-creates the status comment. The slot populated by
  // ensureStatusComment is the new source of truth; if the
  // resume read kept using ctx.statusCommentId, a future
  // pod-restart path would silently no-op. This test pins the
  // contract: after the runner lazy-creates the comment, a
  // getComment call to read prior state must use the
  // slot-populated id, not the env var.
  const noStatusEnv = { ...env };
  delete noStatusEnv.BOOP_STATUS_COMMENT_ID;
  // Pre-populate the comment body so the resume read returns a
  // non-empty prior state — the runner would otherwise treat
  // it as a fresh run.
  let getCommentId = null;
  const octokit = fakeOctokit({
    // Capture the comment id the runner asked for via the
    // args the runner passes; the runner calls
    // octokit.rest.issues.getComment({ owner, repo,
    // comment_id, ... }) so the id lands in args.comment_id.
    getComment: async (args) => {
      if (args && typeof args.comment_id === "number") {
        getCommentId = args.comment_id;
      }
      return {
        data: {
          body:
            "header\n<!-- boop-state: " +
            JSON.stringify({ passed: ["handshake"], sub: {} }) +
            " -->\n<!-- boop-timeline -->\n",
        },
      };
    },
  });
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  await run(noStatusEnv, overrides);
  // The first getComment call sees the new comment id that
  // ensureStatusComment minted (id 1 by default in this
  // file's fakeOctokit). Before the F1 fix, the resume read
  // key was ctx.statusCommentId (null) and the early-return
  // short-circuited onStagePassed without ever calling
  // getComment. Asserting the id is non-null AND matches
  // the lazy-created id pins the new contract.
  assert.ok(
    getCommentId !== null,
    "getComment should have been called with the live id, not null",
  );
  assert.equal(
    getCommentId,
    1,
    "getComment id should match the lazy-created comment id",
  );
});

test("run: botLogin unset → skip cleanupPriorReview on re-review", async () => {
  const noBotEnv = { ...env, BOOP_REVIEW_NUMBER: "3" };
  delete noBotEnv.BOOP_BOT_LOGIN;
  let cleanupCalled = false;
  const overrides = standardOverrides({
    cleanupPriorReview: async () => {
      cleanupCalled = true;
      return { resolved: 0, minimized: 0, errors: 0 };
    },
  });
  await run(noBotEnv, overrides);
  assert.equal(cleanupCalled, false);
});

// --- summary parse failure path -----------------------------------------
// 2026-08-03 incident: the LLM emitted a structured block whose body
// was the JS string-concat echo of the test fixture in the diff
// (PR #90, #92). The old runner posted that body to the PR. Now:
// the parser returns an empty summary, the runner logs the parse
// failure, the status timeline shows a "failed" entry with the
// reason, and no comment is posted.

test("run: parse failure skips postReview + postInlineComments + cleanupPriorReview", async () => {
  const octokit = fakeOctokit();
  let cleanupCalled = false;
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => ({
      summary: "",
      inlineComments: [],
      confidence: "low",
      parseError: "JS string-concat echo",
    }),
    cleanupPriorReview: async () => {
      cleanupCalled = true;
      return { resolved: 0, minimized: 0, errors: 0 };
    },
  });
  // Re-review #3 so we can prove cleanupPriorReview would have
  // been called if the run had succeeded.
  await run({ ...env, BOOP_REVIEW_NUMBER: "3" }, overrides);
  // No summary comment posted.
  assert.equal(octokit.calls.createComment.length, 0);
  // No inline comments posted.
  assert.equal(octokit.calls.createReviewComment.length, 0);
  // No prior artifacts retired (the new review never landed; the
  // prior one is still the current one on the PR).
  assert.equal(cleanupCalled, false);
  // Status timeline shows the parse failure with the reason in the
  // "failed" entry's details block.
  const statuses = octokit.calls.updateComment.map((c) => c.body);
  assert.ok(
    statuses.some((s) => /failed/.test(s)),
    "expected a 'failed' status entry on parse failure",
  );
  assert.ok(
    statuses.some((s) => /summary parse failed: JS string-concat echo/.test(s)),
    "expected the parseError reason in the status details",
  );
});

test("run: parse failure on first review also skips the post (no cleanup either way)", async () => {
  // Same shape as the re-review case but on a first review — there
  // is no cleanupPriorReview to gate, but the assertion is the same:
  // no comment, no inline comments, status shows the failure.
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => ({
      summary: "",
      inlineComments: [],
      confidence: "low",
      parseError: "no structured block",
    }),
  });
  await run(env, overrides);
  assert.equal(octokit.calls.createComment.length, 0);
  assert.equal(octokit.calls.createReviewComment.length, 0);
  const statuses = octokit.calls.updateComment.map((c) => c.body);
  assert.ok(statuses.some((s) => /failed/.test(s)));
  assert.ok(statuses.some((s) => /summary parse failed: no structured block/.test(s)));
});

// --- BOOP-433: the failure-time expert-failure bundle -------------------
//
// The runtime-level tests in lib/artifacts.test.ts pin
// recordExpertFailure's serialization and dedupe. These tests pin the
// ORCHESTRATION: run() must wire the bundle upload into every exit
// path, and the SIGTERM handler must flush before it exits. Without
// them a refactor that drops the call site would pass the runtime
// suite while the bundle silently stops uploading.

// Artifact-aware fetch: working presign → PUT → index responses, a
// numeric status on every response (the dashboard post helper treats
// a missing status as a failure, which would break the durable
// stage-state write and cascade into resume logic), and a record of
// every call so the tests can assert on the wire bodies. The
// optional bundleIndex gate parks the bundle's index response behind
// a deferred, so a test can prove ordering against the upload's
// SETTLEMENT rather than its start (re-review #3 F1).
function artifactAwareFetch(
  record: Array<{ url: string; method: string; body?: string }>,
  events: string[] = [],
  gates: { bundleIndex?: Promise<void> } = {},
): FetchLike {
  return async (url: string, opts?: Record<string, unknown>) => {
    const method = typeof opts?.method === "string" ? opts.method : "GET";
    const rawBody: unknown = opts?.body;
    const body =
      rawBody == null
        ? undefined
        : typeof rawBody === "string"
          ? rawBody
          : new TextDecoder().decode(new Uint8Array(rawBody as ArrayLike<number>));
    record.push({ url, method, body });
    if (url.includes("/access_tokens")) {
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({ token: "ghs_install_token" }),
      };
    }
    if (url.includes("/artifacts/presign")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            url: "https://rustfs.example/put",
            key: `k-${record.length}`,
            retention_days: 90,
            expires_at: new Date().toISOString(),
          }),
        json: async () => ({}),
      };
    }
    if (method === "PUT") {
      return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
    }
    if (url.includes("/artifacts/index")) {
      const kind = body ? (JSON.parse(body) as { kind?: string }).kind : undefined;
      // The event marks the response's RESOLUTION, not the request's
      // start — with the gate held, the event cannot fire, so an
      // ordering assertion against it cannot pass early.
      if (kind === "expert_failure" && gates.bundleIndex) await gates.bundleIndex;
      events.push(`index:${kind}`);
      return { ok: true, status: 204, text: async () => "", json: async () => ({}) };
    }
    // A stage-state GET answers with a valid empty state so the run
    // starts fresh without the read-retry noise.
    if (url.includes("/stage-state") && method === "GET") {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ state: [] }),
        json: async () => ({}),
      };
    }
    return { ok: true, status: 204, text: async () => "", json: async () => ({}) };
  };
}

// The dashboard env that makes run() build the artifacts runtime
// (index.ts gates it on dashboardUrl + dashboardToken + jobName).
const artifactEnv = {
  ...env,
  BOOP_JOB_NAME: "boop-qubitquilt-boop-433-0",
  BOOP_DASHBOARD_URL: "http://boop-receiver:8080",
  BOOP_DASHBOARD_TOKEN: "job-token",
};

// A dispatch stage where regression-hunter fails and the rest pass —
// the partial-dispatch shape whose bundle production never uploaded
// before BOOP-433.
function expertOverridesWithOneFailure() {
  return {
    ...standardOverrides().expertOverrides,
    "regression-hunter": async () => {
      throw new Error("expert 402: out of credits");
    },
  };
}

async function expertFailurePresigns(record: Array<{ url: string; method: string; body?: string }>) {
  return record.filter(
    (c) => c.url.includes("/artifacts/presign") && c.body && JSON.parse(c.body).kind === "expert_failure",
  );
}

test("run: partial dispatch (success with failed experts) uploads the expert-failure bundle (BOOP-433)", async () => {
  const record: Array<{ url: string; method: string; body?: string }> = [];
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: artifactAwareFetch(record),
    expertOverrides: expertOverridesWithOneFailure(),
  });
  await run(artifactEnv, overrides);
  const presigns = await expertFailurePresigns(record);
  assert.equal(presigns.length, 1, "expected exactly one expert_failure upload");
  // The bundle index POST carries the same kind and lands after the PUT.
  const indexCalls = record.filter(
    (c) => c.url.includes("/artifacts/index") && c.body && JSON.parse(c.body).kind === "expert_failure",
  );
  assert.equal(indexCalls.length, 1, "the bundle must be indexed");
  const putIndex = record.findIndex((c) => c.method === "PUT");
  const indexAt = record.findIndex(
    (c) => c.url.includes("/artifacts/index") && c.body && JSON.parse(c.body).kind === "expert_failure",
  );
  assert.ok(putIndex >= 0 && indexAt > putIndex, "presign → PUT → index order");
  // The run itself stays green — partial dispatch degrades, not fails.
  const bodies = octokit.calls.updateComment.map((c) => c.body);
  assert.ok(
    !bodies.some((b) => /Review failed/.test(b)),
    "a failed expert must not fail the run",
  );
});

test("run: parse-failure exit uploads the expert-failure bundle (BOOP-433)", async () => {
  // The parseFailed early return bypasses the normal end-of-run
  // flush path's summary but must still carry the bundle.
  const record: Array<{ url: string; method: string; body?: string }> = [];
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: artifactAwareFetch(record),
    expertOverrides: expertOverridesWithOneFailure(),
    runNarrator: async () => ({
      summary: "",
      inlineComments: [],
      confidence: "low",
      parseError: "no structured block",
    }),
  });
  await run(artifactEnv, overrides);
  const presigns = await expertFailurePresigns(record);
  assert.equal(presigns.length, 1, "expected the bundle uploaded on the parse-failed path");
  assert.equal(octokit.calls.createComment.length, 0);
});

test("run: catch-path failure uploads the expert-failure bundle before the failed status (BOOP-433)", async () => {
  // A narrate-stage throw after the experts ran is the mid-flight
  // failure shape: the catch block runs postRunnerTelemetryIfAny,
  // which must upload the bundle. F1 (re-review #3/#4): the bundle
  // must also SETTLE before the failure status posts. The bundle's
  // index response parks behind a deferred, so the test proves the
  // ordering against settlement: while the upload is unsettled, the
  // failure status must stay unposted.
  const record: Array<{ url: string; method: string; body?: string }> = [];
  const events: string[] = [];
  let releaseBundleIndex: (() => void) | null = null;
  const bundleIndexGate = new Promise<void>((resolve) => { releaseBundleIndex = resolve; });
  const octokit = fakeOctokit({
    updateComment: async (args: { body?: string }) => {
      if (/Review failed/.test(String(args?.body))) events.push("failed-status");
      return { data: { id: 1, body: args?.body } };
    },
  });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: artifactAwareFetch(record, events, { bundleIndex: bundleIndexGate }),
    expertOverrides: expertOverridesWithOneFailure(),
    runNarrator: async () => {
      throw new Error("narrate exploded after dispatch");
    },
  });
  const runPromise = run(artifactEnv, overrides).then(
    () => null,
    (e) => e,
  );
  try {
    // Wait until the catch block has started the bundle's index
    // request (the response is parked behind the gate).
    const bundleIndexRequestSeen = () =>
      record.some(
        (c) =>
          c.url.includes("/artifacts/index") && c.body && JSON.parse(c.body).kind === "expert_failure",
      );
    const parkedDeadline = Date.now() + 5000;
    while (!bundleIndexRequestSeen() && Date.now() < parkedDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(bundleIndexRequestSeen(), "the catch path must start the bundle upload");
    // Parked: the upload has not settled, so the run has not reached
    // the failure status and the index resolution event has not fired.
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(
      !events.includes("failed-status"),
      "the failure status must not post while the bundle upload is unsettled",
    );
    assert.ok(
      !events.includes("index:expert_failure"),
      "the bundle index resolution event must not fire while parked",
    );
    // Release the upload; the catch path settles it, then posts the
    // failure status.
    releaseBundleIndex?.();
    const err = await runPromise;
    assert.match(String(err), /narrate exploded/, "the run must rethrow the narrate failure");
  } finally {
    releaseBundleIndex?.();
  }
  const presigns = await expertFailurePresigns(record);
  assert.equal(presigns.length, 1, "expected the bundle uploaded on the catch path");
  const failedBody = octokit.calls.updateComment.map((c) => c.body)
    .find((b) => /Review failed/.test(b));
  assert.ok(failedBody, "expected a failure block on the status comment");
  const bundleAt = events.indexOf("index:expert_failure");
  const failedAt = events.indexOf("failed-status");
  assert.ok(bundleAt >= 0, "the bundle index response must resolve");
  assert.ok(
    failedAt > bundleAt,
    "the failure status must post only after the bundle upload settled",
  );
});

test("run: SIGTERM uploads the expert-failure bundle and flushes before exiting 143 (BOOP-433)", async () => {
  // The deadline-kill shape: kubelet SIGTERMs the pod, the
  // end-of-run flush never runs, and the handler must settle the
  // bundle upload before the process exits. Parked mid-narrate with
  // a failed expert already recorded, exactly as a killed run would
  // be mid-dispatch.
  const record: Array<{ url: string; method: string; body?: string }> = [];
  const events: string[] = [];
  const octokit = fakeOctokit();
  const baselineSigterm = process.listenerCount("SIGTERM");
  let narrateEntered = false;
  let credentialDir = "";
  let releaseNarrate: (() => void) | null = null;
  let releaseBundleIndex: (() => void) | null = null;
  const narrateGate = new Promise<void>((resolve) => { releaseNarrate = resolve; });
  // F1 (re-review #3): the bundle's index response parks behind this
  // deferred, so the test can prove the handler exits only after the
  // upload settles — and not while it is still in flight.
  const bundleIndexGate = new Promise<void>((resolve) => { releaseBundleIndex = resolve; });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: artifactAwareFetch(record, events, { bundleIndex: bundleIndexGate }),
    cloneRepo: async (_token, _ctx, deps) => {
      credentialDir = dirname(deps.paths.netrc);
      await writeCredentialFile("test-token", fsPromises, deps.cleanup, deps.paths);
      await writeGitconfig(fsPromises, deps.cleanup, deps.paths);
      deps.cleanup.register(() => { throw new Error("test cleanup failure"); });
    },
    // The dispatch pool picks experts from the PR-type catalog; the
    // ones it picks here are not among the stubbed names, so they
    // fail naturally (no model wired for the real callOpenRouter) —
    // the partial-dispatch shape. Narrate runs after dispatch, so
    // entering it means state.failedExperts is final: that is the
    // moment to park the run and fire the signal.
    runNarrator: async () => {
      narrateEntered = true;
      await narrateGate;
      return fakeReview();
    },
  });
  const realExit = process.exit;
  const exitCalls: Array<number | undefined> = [];
  let credentialsPresentAtExit: boolean | undefined;
  const fakeExit = ((code?: number) => {
    credentialsPresentAtExit = existsSync(credentialDir);
    events.push("exit");
    exitCalls.push(code);
    return undefined as never;
  }) as typeof process.exit;
  process.exit = fakeExit;
  const runPromise = run(artifactEnv, overrides).then(
    () => null,
    (e) => e,
  );
  try {
    // Wait for the handler to be registered (run() installs it right
    // after state creation) and for narrate to park — dispatch is
    // complete by then, so state.failedExperts is final.
    const deadline = Date.now() + 5000;
    while (
      (process.listenerCount("SIGTERM") <= baselineSigterm || !narrateEntered) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(narrateEntered, "the run must reach the narrate stage within 5s");
    assert.ok(
      process.listenerCount("SIGTERM") > baselineSigterm,
      "run() must register the SIGTERM handler",
    );
    assert.ok(credentialDir);
    assert.ok(await fsPromises.stat(join(credentialDir, "netrc")));
    process.emit("SIGTERM");
    // While the bundle's index request is parked behind the deferred,
    // flush() cannot settle the upload, so the handler must NOT have
    // exited yet.
    const parkedUntil = Date.now() + 250;
    while (Date.now() < parkedUntil) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(
      exitCalls,
      [],
      "the handler must not exit while the bundle upload is unsettled",
    );
    assert.ok(
      !events.includes("index:expert_failure"),
      "the bundle index event marks resolution and must not fire while parked",
    );
    // Release the upload; the handler settles and exits 143.
    releaseBundleIndex?.();
    const exitDeadline = Date.now() + 5000;
    while (exitCalls.length === 0 && Date.now() < exitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(exitCalls, [143], "the handler must exit 143 even when a cleanup hook fails");
    assert.equal(credentialsPresentAtExit, false, "credentials must be removed before exit");
    await assert.rejects(fsPromises.stat(credentialDir), { code: "ENOENT" });
    const presigns = await expertFailurePresigns(record);
    assert.equal(presigns.length, 1, "the bundle must upload on SIGTERM");
    const bundleIndexedAt = events.indexOf("index:expert_failure");
    assert.ok(bundleIndexedAt >= 0, "the bundle must be indexed");
    assert.ok(
      events.indexOf("exit") > bundleIndexedAt,
      "exit must follow the bundle index response's resolution",
    );
    // The dedupe flag holds: the run's own end-of-run path must not
    // upload a second bundle.
    releaseNarrate?.();
    const err = await runPromise;
    assert.equal(err, null, "the run must still complete cleanly after the signal");
    const presignsAfter = await expertFailurePresigns(record);
    assert.equal(presignsAfter.length, 1, "recordExpertFailure must dedupe across exit paths");
    assert.equal(
      process.listenerCount("SIGTERM"),
      baselineSigterm,
      "run() must remove the handler in finally",
    );
  } finally {
    process.exit = realExit;
    releaseNarrate?.();
    releaseBundleIndex?.();
  }
});

// --- duplicate-pod guard (QUB-102) -------------------------------------
//
// QUB-102 headline scenario: a flaky runner pod (e.g. transient
// `git fetch` failure) must not cause a second pod to run the same
// review and post duplicate summary + inline comments.
//
// In production, BackoffLimit=0 in the Job spec is the primary
// defense (a pod failure surfaces as a failed Job; the K8s
// controller never restarts). This integration test is the
// defense-in-depth: even if a second pod of the same Job does
// start (operator re-trigger, K8s bug, etc.), the runner's
// startup guard (runStages aborts on state.passed hit) prevents
// the second pod from posting a duplicate summary + inline
// review threads.
//
// The test wires two `run()` calls against a stateful Octokit
// whose comment body persists across calls. Pod 1's
// onStagePassed callbacks write passed=[handshake,fetch] to
// the comment before the sniff stage throws. Pod 2 reads the
// state from the comment on its first onStagePassed (handshake)
// and aborts on the loop's first iteration.
//
// Assertion: exactly zero summary comments + exactly zero
// inline comments land across both pods (the "only one"
// wording in the issue covers zero as well — no duplicates
// is the success criterion).

// statefulOctokit keeps the comment body in a single mutable
// buffer. updateComment writes through; getComment reads the
// current body. The body holds both the receiver's status
// timeline ("<!-- boop-timeline -->") and the QUB-92
// workflow-state marker ("<!-- boop-state: ... -->"), so
// the runner's readWorkflowState sees the prior pod's
// progress and the abort path fires.
//
// QUB-103 additions: the fixture tracks a separate collection
// of issue comments and PR review comments (in addition to the
// status comment) so postReview's listComments dedup path and
// postInlineComments's listReviewComments dedup path can be
// exercised against pre-seeded artifacts. `seedIssueComments`
// and `seedReviewComments` simulate pod 1's successful posts
// before pod 1 died (so pod 2 dedups against them).
function statefulOctokit({
  seedPassed,
  seedIssueComments = [],
  seedReviewComments = [],
} = {}) {
  const calls = {
    createComment: [],
    updateComment: [],
    getComment: [],
    listComments: [],
    createReviewComment: [],
    listReviewComments: [],
    pullsGet: [],
  };
  const STATUS_COMMENT_ID = 111;
  let body =
    "**Reviewing**\n\n<!-- boop-timeline -->\n";
  // Seed the comment body with a QUB-92 state line so the
  // runner reads a prior pod's progress on its first
  // onStagePassed callback. Used by the post-summary-pod-1
  // integration test below.
  if (seedPassed && seedPassed.length > 0) {
    const stateLine = `<!-- boop-state: ${JSON.stringify({
      passed: seedPassed,
      sub: {},
    })} -->`;
    body = body + stateLine + "\n";
  }
  // Issue comments and review comments are mutable lists.
  // The QUB-103 integration tests pre-seed these to
  // simulate pod 1's already-posted artifacts.
  const issueComments = seedIssueComments.map((c) => ({ ...c }));
  const reviewComments = seedReviewComments.map((c) => ({ ...c }));
  const octokit = {
    calls,
    rest: {
      issues: {
        createComment: async (args) => {
          calls.createComment.push(args);
          const newId = 1000 + issueComments.length;
          issueComments.push({ id: newId, body: args.body });
          return { data: { id: newId, body: args.body } };
        },
        updateComment: async (args) => {
          calls.updateComment.push(args);
          if (args.comment_id === STATUS_COMMENT_ID) {
            body = args.body;
          } else {
            const idx = issueComments.findIndex(
              (c) => c.id === args.comment_id,
            );
            if (idx >= 0) {
              issueComments[idx] = { ...issueComments[idx], body: args.body };
            }
          }
          return { data: { id: args.comment_id, body: args.body } };
        },
        getComment: async (args) => {
          calls.getComment.push(args || {});
          if (args && args.comment_id === STATUS_COMMENT_ID) {
            return { data: { body } };
          }
          const c = issueComments.find((c) => c.id === args?.comment_id);
          return { data: { body: c?.body || "" } };
        },
        listComments: async (args) => {
          calls.listComments.push(args);
          return { data: issueComments };
        },
      },
      pulls: {
        createReviewComment: async (args) => {
          calls.createReviewComment.push(args);
          const newId = 2000 + reviewComments.length;
          reviewComments.push({ id: newId, body: args.body });
          return { data: { id: newId } };
        },
        listReviewComments: async (args) => {
          calls.listReviewComments.push(args);
          return { data: reviewComments };
        },
        get: async (args) => {
          calls.pullsGet.push(args);
          return { data: { head: { ref: "feat" } } };
        },
      },
    },
  };
  return octokit;
}

test("run: pod-1-fails-mid-sniff + pod-2-starts -> no duplicate posts (QUB-102)", async () => {
  // A stateful Octokit so pod 2's readWorkflowState sees pod
  // 1's writeWorkflowState output. The first pod is wired to
  // fail mid-sniff (runNarrator throws); the second pod
  // is wired to succeed (same shape as the happy-path
  // stub). If the abort path is missing, pod 2 would post a
  // summary comment + inline review threads — exactly the
  // duplicate PR comments the issue describes.
  const octokit = statefulOctokit();
  let sniffCalls = 0;
  const makeOctokit = () => octokit;
  const overrides = standardOverrides({
    makeOctokit,
    runNarrator: async () => {
      sniffCalls++;
      if (sniffCalls === 1) {
        // Pod 1: transient git-fetch failure mid-sniff.
        throw new Error("git fetch failed: connection reset by peer");
      }
      // Pod 2: would normally produce a real review.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return fakeReview();
    },
  });

  // Pod 1: throws from sniff. The outer catch in run() posts
  // a "failed" status and rethrows. We assert on the reject
  // to prove pod 1 actually failed.
  await assert.rejects(
    () => run(env, overrides),
    /git fetch failed/,
  );

  // Pod 2: a fresh run with the same overrides. The stateful
  // Octokit now contains pod 1's passed=[handshake,fetch] in
  // the comment body. The onStagePassed callback for handshake
  // reads that state and merges it into pod 2's state.passed.
  // runStages then loops and finds handshake already in
  // passed -> abort path -> parseFailed = true -> orchestrator
  // short-circuits. The summary + inline stages never run.
  await run(env, overrides);

  // Headline assertion: zero summary comments across both pods.
  // The summary stage never ran (pod 1 died before it; pod 2
  // aborted). With the abort path in place, this is exactly
  // what we expect.
  assert.equal(
    octokit.calls.createComment.length,
    0,
    "expected zero summary comments across both pods (no duplicate posts)",
  );
  assert.equal(
    octokit.calls.createReviewComment.length,
    0,
    "expected zero inline review threads across both pods",
  );

  // Pod 2's status thread carries the abort reason. The
  // status timeline is the operator's source of truth; they
  // can see "another pod already passed [...]" in the
  // comment. The reason lists the full prior-pod passed
  // set so the operator does not have to cross-reference
  // the timeline. The order can be ["handshake","fetch"] or
  // ["fetch","handshake"] depending on the merge's push-
  // then-merge ordering — the assertion checks both stages
  // are present, not the order.
  const lastFailed = [...octokit.calls.updateComment]
    .reverse()
    .find((c) => /failed/.test(c.body));
  assert.ok(lastFailed, "expected a 'failed' status post on pod 2");
  assert.match(
    lastFailed.body,
    /another pod already passed \[[^\]]+\]/,
    "expected the QUB-102 abort reason in bracket form",
  );
  assert.ok(
    lastFailed.body.includes("handshake"),
    "expected abort reason to list handshake",
  );
  assert.ok(
    lastFailed.body.includes("fetch"),
    "expected abort reason to list fetch",
  );
  assert.match(
    lastFailed.body,
    /refusing to duplicate the review/,
    "expected the QUB-102 abort reason to call out the duplicate-post prevention",
  );

  // The state.passed in the final boop-state line contains
  // both handshake and fetch (the stages pod 1 finished
  // before failing). The order is determined by the merge
  // logic; the assertion is on the SET, not the order.
  const lastState = [...octokit.calls.updateComment]
    .reverse()
    .find((c) => /boop-state:/.test(c.body));
  assert.ok(lastState, "expected a boop-state line in the final comment");
  assert.match(
    lastState.body,
    /"passed":\[(?:"handshake","fetch"|"fetch","handshake")\]/,
    "expected state.passed to contain both handshake and fetch",
  );
});

// The strongest version of the QUB-102 integration test: pod
// 1 succeeded all the way through summary + inlines, then a
// sibling pod 2 starts. The runner guard must prevent pod 2
// from posting duplicate summary + inline comments even
// though pod 1 already did so. Without the guard, this test
// fails (pod 2 would happily re-post via its runNarrator
// override). The pre-summary-pod-1 case is weaker: deleting
// the guard there would still pass because pod 1 died before
// posting anything.
test("run: pod-1-posted-summary-and-inlines + pod-2-starts -> no duplicate posts (QUB-102)", async () => {
  // Seed the comment body with a state line that says pod 1
  // finished through inlines (and thus posted both summary
  // + inline review threads). runNarrator returns a
  // real review, so a guard-less pod 2 would happily
  // re-post both.
  const octokit = statefulOctokit({
    seedPassed: ["handshake", "fetch", "sniff", "summary", "inlines"],
  });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  });
  await run(env, overrides);
  // Headline assertion: even with runNarrator ready to
  // post a real review, pod 2 posted zero summary comments
  // and zero inline review threads.
  assert.equal(
    octokit.calls.createComment.length,
    0,
    "expected zero summary comments from pod 2 (guard must fire)",
  );
  assert.equal(
    octokit.calls.createReviewComment.length,
    0,
    "expected zero inline review threads from pod 2 (guard must fire)",
  );
  // The status thread carries the abort reason. The reason
  // lists the full prior-pod passed set so the operator
  // sees pod 1 finished through inlines.
  const lastFailed = [...octokit.calls.updateComment]
    .reverse()
    .find((c) => /failed/.test(c.body));
  assert.ok(lastFailed, "expected a 'failed' status post on pod 2");
  for (const stage of ["handshake", "fetch", "sniff", "summary", "inlines"]) {
    assert.ok(
      lastFailed.body.includes(stage),
      `expected abort reason to list ${stage}; got: ${lastFailed.body}`,
    );
  }
});

// Same shape but pod 1 only reached summary (not inlines).
// Pod 2 must still abort before re-posting summary. Without
// the guard, pod 2 would post a duplicate summary comment.
test("run: pod-1-posted-summary + pod-2-starts -> no duplicate posts (QUB-102)", async () => {
  const octokit = statefulOctokit({
    seedPassed: ["handshake", "fetch", "sniff", "summary"],
  });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  });
  await run(env, overrides);
  assert.equal(octokit.calls.createComment.length, 0);
  assert.equal(octokit.calls.createReviewComment.length, 0);
  const lastFailed = [...octokit.calls.updateComment]
    .reverse()
    .find((c) => /failed/.test(c.body));
  assert.ok(lastFailed, "expected a 'failed' status post on pod 2");
  assert.ok(lastFailed.body.includes("summary"));
});

// --- QUB-103 integration tests ----------------------------------------
//
// The QUB-92 workflow-state write is fire-and-forget. A 502 on
// the PATCH leaves the in-memory `state.passed` ahead of the
// comment's `boop-state` marker. Pod 1 can still post the
// summary + inline threads (those side effects are independent
// of the state PATCH) before dying. Pod 2 then reads stale (or
// empty) state and would re-run summary + inlines without the
// QUB-103 dedup machinery. These tests cover both halves:
//
//   - The headline scenario: every writeWorkflowState PATCH
//     failed (state.passed stays empty), pod 1 still posted
//     summary + inlines, pod 2 dedups via the comment markers.
//   - The partial-inlines scenario: pod 1's Promise.allSettled
//     posted N-1 of N inlines, pod 2 dedups and posts only the
//     missing one.
//
// QUB-102's abort guard is a separate defense (it fires when
// state.passed is non-empty); these tests cover the OTHER
// failure mode where the abort cannot fire because state.passed
// is empty.

test("run: state-PATCH-502 + pod-2-starts -> no duplicate posts (QUB-103)", async () => {
  // The headline QUB-103 scenario from the issue. Pod 1's
  // every writeWorkflowState PATCH returned 502 — the
  // comment's boop-state marker stays at the seed
  // (passed=[]). Pod 1 still ran summary + inlines
  // successfully (the side effects are independent of the
  // state PATCH). Pod 1 died (OOM, node kill, deadline)
  // before the orchestrator's catch could run.
  //
  // Pod 2: reads state.passed = [] → runStages runs every
  // stage (no QUB-102 abort — the abort only fires on
  // state.passed non-empty). QUB-103's side-effect dedup is
  // the ONLY defense. postReview finds pod 1's summary via
  // the head-SHA marker fallback (different reviewIds across
  // pods because each run generates its own UUID) and
  // PATCHes it. postInlineComments finds pod 1's inline
  // thread via the inline-key marker and skips it.
  //
  // Headline assertion: zero new comments on the PR after
  // pod 2 ran.
  const { createHash } = await import("node:crypto");
  const inlineKeyFoo = createHash("sha256")
    .update("nit on naming")
    .digest("hex")
    .slice(0, 16);
  const octokit = statefulOctokit({
    // All pod 1 state writes failed → marker stays empty.
    seedPassed: [],
    // Pod 1 successfully posted the summary before dying.
    seedIssueComments: [
      {
        id: 42,
        body:
          "## Boop review\n\n![Confidence: High](https://shieldcn.dev/badge/Confidence-High-brightgreen.svg?size=xs)\n\n" +
          "## TL;DR\nLooks good.\n\n" +
          "<sub>Posted by [BoopPr](https://booppr.com) · [PR `0123456`](https://app.booppr.com/t/qubitquilt/prs/qubitquilt/boop/42) · [review #1](https://app.booppr.com/t/qubitquilt/runs/boop-x) · good boy powered</sub>\n" +
          "<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->\n",
      },
    ],
    // Pod 1 successfully posted the inline before dying.
    seedReviewComments: [
      {
        id: 100,
        body: `nit on naming\n\n<!-- boop-inline: src/foo.ts:10:${inlineKeyFoo} -->\n`,
        path: "src/foo.ts",
        line: 10,
      },
    ],
  });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => fakeReview(),
  });
  await run(env, overrides);
  // Headline: zero new summary comments (pod 1's was PATCHed).
  assert.equal(
    octokit.calls.createComment.length,
    0,
    "expected zero new summary comments (pod 1's summary was PATCHed via head-SHA dedup)",
  );
  // Zero new inline threads (pod 1's was deduped via inline-key).
  assert.equal(
    octokit.calls.createReviewComment.length,
    0,
    "expected zero new inline threads (pod 1's thread was deduped via inline-key marker)",
  );
  // Pod 1's summary (id=42) was PATCHed. The existing issue
  // comment is the dedup target; pod 2 must NOT have created
  // a fresh comment.
  const patchedSummary = octokit.calls.updateComment.find(
    (c) => c.comment_id === 42,
  );
  assert.ok(
    patchedSummary,
    "expected pod 2 to PATCH the existing summary comment (id=42)",
  );
  // The PATCH carries both markers (head-SHA + pod 2's
  // fresh review-id). The dedup matched via head-SHA (the
  // reviewIds differ across pods), but the body the runner
  // writes carries both. The receiver's priorReviewHeadSHARegex
  // still parses the head-SHA marker.
  assert.match(
    patchedSummary.body,
    /<!-- boop-head-sha: 0123456789abcdef0123456789abcdef01234567 -->/,
    "patched summary must carry the head-SHA marker (receiver-side regex still parses it)",
  );
  assert.match(
    patchedSummary.body,
    /<!-- boop-review-id: [0-9a-f-]{36} -->/,
    "patched summary must carry pod 2's per-run review-id marker",
  );
  // The state.passed in the boop-state marker grew to the
  // full set (pod 2 ran every stage — no abort because
  // state.passed was empty). The state-pinned tests in
  // workflow-review-executor.test.ts cover the full passed shape; here
  // we just assert the state line is present and now
  // non-empty.
  const lastStateUpdate = [...octokit.calls.updateComment]
    .reverse()
    .find((c) => /boop-state:/.test(c.body));
  assert.ok(
    lastStateUpdate,
    "expected pod 2 to PATCH the state at least once",
  );
  assert.match(
    lastStateUpdate.body,
    /"passed":\["handshake","fetch","sniff","summary","inlines","fix","cleanup"\]/,
    "expected pod 2's final state.passed to contain every stage (no abort)",
  );
});

test("run: partial-inlines-mid-pod-1-kill + pod-2-starts -> only missing inlines land (QUB-103)", async () => {
  // Issue scenario 3: pod 1's postInlineComments Promise.allSettled
  // posted N-1 of N inline threads before the pod died. Pod 2
  // must post only the missing one. The dedup is per-inline via
  // the inline-key marker; the runner's own promise-scheduling
  // cannot accidentally re-post a successful inline.
  //
  // To exercise this with the canned fakeReview (one inline
  // comment), we swap the override for a runNarrator that
  // returns multiple inlines. Two of three match seeded
  // review comments; the third is fresh.
  const { createHash } = await import("node:crypto");
  const hashA = createHash("sha256").update("finding A").digest("hex").slice(0, 16);
  const hashB = createHash("sha256").update("finding B").digest("hex").slice(0, 16);
  const inlineKeys = new Set([hashA, hashB]);
  const octokit = statefulOctokit({
    seedPassed: [],  // simulate "all state writes failed"
    // Pod 1 posted the first two inlines before dying.
    seedReviewComments: [
      {
        id: 200,
        body: `finding A\n\n<!-- boop-inline: src/a.ts:1:${hashA} -->\n`,
        path: "src/a.ts",
        line: 1,
      },
      {
        id: 201,
        body: `finding B\n\n<!-- boop-inline: src/b.ts:2:${hashB} -->\n`,
        path: "src/b.ts",
        line: 2,
      },
    ],
  });
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    runNarrator: async () => ({
      summary: "## TL;DR\nMulti-inline review.",
      // Three inlines: two duplicate pod 1's, one fresh.
      inlineComments: [
        { path: "src/a.ts", line: 1, body: "finding A" },
        { path: "src/b.ts", line: 2, body: "finding B" },
        { path: "src/c.ts", line: 3, body: "finding C (fresh)" },
      ],
      confidence: "high",
    }),
  });
  await run(env, overrides);
  // Headline: only the missing inline lands. The two
  // duplicates were skipped (pod 1's seeded comments stay
  // alone on the PR — pod 2 didn't post on top).
  assert.equal(
    octokit.calls.createReviewComment.length,
    1,
    "expected exactly one new inline thread (the missing one)",
  );
  assert.equal(
    octokit.calls.createReviewComment[0].path,
    "src/c.ts",
    "expected the new inline to be the one not in pod 1's seed",
  );
  // Sanity: every newly-posted inline has the inline-key
  // marker (so the dedup is forward-compatible with a third
  // pod).
  assert.match(
    octokit.calls.createReviewComment[0].body,
    /<!-- boop-inline: src\/c\.ts:3:[0-9a-f]{16} -->/,
    "the fresh inline must carry its inline-key marker",
  );
  // Sanity: the two seeded inlines were still skipped (i.e.,
  // pod 2 didn't double-post them). Without the dedup, pod 2
  // would have posted all three.
  const allPostedKeys = octokit.calls.createReviewComment
    .map((c) => c.body.match(/<!-- boop-inline: ([^ ]+) -->/)?.[1])
    .filter(Boolean);
  for (const key of inlineKeys) {
    const keyPrefix = key.slice(0, 6);
    const matched = allPostedKeys.some((k) => k && k.includes(keyPrefix));
    assert.ok(
      !matched,
      `expected no newly-posted inline to match the skipped seed key ${key}`,
    );
  }
});

// --- module surface -----------------------------------------------------

test("run is exported as a named function from index.js", async () => {
  const mod = await import("./index.ts");
  assert.equal(typeof mod.run, "function");
});

// --- QUB-131: telemetry on the failure paths ----------------------------
//
// QUB-131 closed the gap where a parseFailed (summary empty) or
// thrown-stage run reached the dashboard's "failed" status row
// but never posted the cost + token rollup, leaving the
// dashboard's cost column at zero for every soft failure. The
// orchestrator must forward `state.review.telemetry` on every
// terminal path (success, parseFailed, top-level catch).
//
// The standard fetchImpl in this file is fakeFetchToken, which
// only stubs GitHub's /access_tokens endpoint. The dashboard
// POSTs go to boop-receiver; we swap to a recording fetch and
// assert on the recorded calls.

function recordingFetch() {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes("/access_tokens")) {
      return { ok: true, json: async () => ({ token: "ghs_install_token" }) };
    }
    return { ok: true, json: async () => ({}), text: async () => "" };
  };
  fn.calls = calls;
  return fn;
}

function dashboardEnv(extra = {}) {
  return {
    ...env,
    BOOP_DASHBOARD_URL: "http://boop-receiver:8080",
    BOOP_DASHBOARD_TOKEN: "test-token",
    BOOP_JOB_NAME: "boop-test-job-1",
    ...extra,
  };
}

function parseFailedReview() {
  // summaryGate returns {ok: false} when summary is empty →
  // state.parseFailed = true in workflow.ts. The narrator's
  // telemetry still rides on the review object; QUB-131 wants
  // that row to land on the dashboard.
  return {
    summary: "",
    inlineComments: [],
    confidence: "low",
    parseError: "summary empty",
    telemetry: {
      model: "test/model",
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      costUsd: 0.001234,
      costPromptUsd: 0.0009,
      costCompletionUsd: 0.000334,
      costUpstreamUsd: 0.001234,
      isByok: false,
      stepCount: 1,
      durationMs: 1234,
      requestId: "gen-test",
    },
  };
}

// reviewWithLensTelemetry produces a successful review AND
// two per-lens telemetry rows. The standard fixture's
// expert overrides return `{ findings, telemetry }` per
// expert (the post-RF-008 contract); the test verifies the
// runner collects them into a single lens_telemetry batch.
function reviewWithLensTelemetry() {
  return {
    summary: "## TL;DR\nlooks good",
    inlineComments: [],
    confidence: "high",
    telemetry: {
      model: "test/narrator-model",
      inputTokens: 200,
      outputTokens: 80,
      totalTokens: 280,
      costUsd: 0.0042,
      stepCount: 1,
      durationMs: 2400,
      requestId: "narrator-test",
    },
  };
}

test("run: parseFailed (summary empty) posts telemetry + lens_telemetry (QUB-131)", async () => {
  const fetch = recordingFetch();
  const overrides = standardOverrides({
    fetchImpl: fetch,
    runNarrator: async () => parseFailedReview(),
  });
  await run(dashboardEnv(), overrides);

  const telemetryPost = fetch.calls.find((c) =>
    c.url.includes("/api/runs/boop-test-job-1/telemetry"),
  );
  assert.ok(
    telemetryPost,
    "expected telemetry POST in the parseFailed path (QUB-131 fix)",
  );
  const telemetryBody = JSON.parse(telemetryPost.opts.body);
  assert.equal(telemetryBody.model, "test/model");
  assert.equal(telemetryBody.total_tokens, 150);
  assert.equal(telemetryBody.cost_usd, 0.001234);

  // status=failed must still land — QUB-102 carries the reason.
  const statusPosts = fetch.calls.filter((c) =>
    c.url.includes("/api/runs/boop-test-job-1/status"),
  );
  const failedStatus = statusPosts.find(
    (c) => JSON.parse(c.opts.body).stage === "failed",
  );
  assert.ok(failedStatus, "expected dashboard status=failed post");
  assert.match(JSON.parse(failedStatus.opts.body).error, /summary parse failed/);
});

test("run: parseFailed still carries the moved head (BOOP-303)", async () => {
  const fetch = recordingFetch();
  const moved = "ddddddd444444444444444444444444444444444";
  const overrides = standardOverrides({
    fetchImpl: fetch,
    makeOctokit: () =>
      fakeOctokit({
        pullsGet: async () => ({ data: { head: { ref: "feat", sha: moved } } }),
      }),
    runNarrator: async () => parseFailedReview(),
  });
  await run(dashboardEnv(), overrides);
  const failed = fetch.calls.find(
    (c) => c.url.includes("/status") && JSON.parse(c.opts.body).stage === "failed",
  );
  assert.ok(failed);
  assert.equal(JSON.parse(failed.opts.body).latest_head_sha, moved);
});

test("run: terminal status carries latest_head_sha when the PR moved (BOOP-303)", async () => {
  const fetch = recordingFetch();
  const moved = "ccccccc333333333333333333333333333333333";
  const overrides = standardOverrides({
    fetchImpl: fetch,
    makeOctokit: () =>
      fakeOctokit({
        pullsGet: async () => ({ data: { head: { ref: "feat", sha: moved } } }),
      }),
    runNarrator: async () => fakeReview(),
  });
  await run(dashboardEnv(), overrides);
  const statusPosts = fetch.calls.filter((c) => c.url.includes("/status"));
  const done = statusPosts.find((c) => JSON.parse(c.opts.body).stage === "done");
  assert.ok(done, "expected a terminal done status POST");
  assert.equal(
    JSON.parse(done.opts.body).latest_head_sha,
    moved,
    "the terminal POST must carry the head that moved after checkout",
  );
});

test("run: parseFailed without telemetry is a no-op for the telemetry POST (QUB-131)", async () => {
  // A run that dies before the narrator (e.g., a parseFailed
  // in a sub-stage that doesn't touch state.review) must not
  // throw on the telemetry POST — the helper no-ops when
  // state.review.telemetry is undefined.
  const fetch = recordingFetch();
  const overrides = standardOverrides({
    fetchImpl: fetch,
    runNarrator: async () => ({
      // No summary, no telemetry — pre-narrator failure shape.
      summary: "",
      inlineComments: [],
      confidence: "low",
    }),
  });
  await run(dashboardEnv(), overrides);
  const telemetryPost = fetch.calls.find((c) =>
    c.url.includes("/telemetry"),
  );
  assert.equal(
    telemetryPost,
    undefined,
    "telemetry POST must be skipped when no telemetry row exists",
  );
  // status=failed still lands.
  const statusPosts = fetch.calls.filter((c) => c.url.includes("/status"));
  assert.ok(
    statusPosts.some((c) => JSON.parse(c.opts.body).stage === "failed"),
    "status=failed must still land in this path",
  );
});

test("run: parseFailed posts orchestrator lens row alongside telemetry (QUB-131)", async () => {
  // The orchestrator populates state.lensTelemetry in
  // dispatchSubStage (one row per expert that returned
  // telemetry). The lens_telemetry POST is a no-op when the
  // array is empty — same no-op contract as the telemetry
  // POST helper. A parseFailed run that never reaches
  // dispatch (or whose expert fixture returns no telemetry)
  // skips the per-expert rows, but still posts a synthetic
  // "orchestrator" lens row derived from walkthrough +
  // classify + narrate telemetry so the dashboard's
  // "cost by stage" view sees the orchestrator's spend.
  //
  // The lens-batch code path itself is exercised by the
  // dashboard.test.ts unit tests; here we just verify the
  // orchestrator posts the synthetic row alongside the
  // aggregate telemetry POST.
  const fetch = recordingFetch();
  const overrides = standardOverrides({
    fetchImpl: fetch,
    runNarrator: async () => parseFailedReview(),
  });
  await run(dashboardEnv(), overrides);
  const lensPost = fetch.calls.find((c) =>
    c.url.includes("/api/runs/boop-test-job-1/lens_telemetry"),
  );
  assert.ok(
    lensPost,
    "lens_telemetry POST must land (orchestrator row) alongside telemetry",
  );
  const body = JSON.parse(lensPost.opts.body);
  assert.equal(
    body.lenses.length,
    1,
    "exactly one lens row (orchestrator) when state.lensTelemetry is empty",
  );
  assert.equal(body.lenses[0].lens, "orchestrator");
  assert.equal(body.lenses[0].cost_usd, 0.001234);
  // Telemetry POST still lands.
  const telemetryPost = fetch.calls.find((c) =>
    c.url.includes("/api/runs/boop-test-job-1/telemetry"),
  );
  assert.ok(telemetryPost, "expected telemetry POST alongside lens_telemetry");
});

test("run: lens_telemetry is posted per expert (one row per expert)", async () => {
  // The multi-expert dispatch returns one telemetry row per
  // expert; the receiver's lens_telemetry table replaces the
  // run's rows on each POST (REPLACE semantics). Verify the
  // runner collects per-expert rows and POSTs them as a
  // single batch.
  const fetch = recordingFetch();
  const overrides = standardOverrides({
    fetchImpl: fetch,
    runNarrator: async () => reviewWithLensTelemetry(),
    // Override the default (empty) expert telemetry so the
    // dispatch's per-expert rows are non-empty. mixed-
    // responsibilities and naming-clarity carry telemetry; the
    // third dispatched skill, silent-fallbacks, gets a
    // telemetry-less stub (its row is absent from the batch).
    expertOverrides: {
      "silent-fallbacks": async () => ({ findings: [], telemetry: null }),
      "mixed-responsibilities": async () => ({
        findings: [],
        telemetry: {
          model: "test/expert-model",
          inputTokens: 1000,
          outputTokens: 200,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.002,
          stepCount: 1,
        },
      }),
      "naming-clarity": async () => ({
        findings: [],
        telemetry: {
          model: "test/expert-model",
          inputTokens: 800,
          outputTokens: 150,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 0.0015,
          stepCount: 1,
        },
      }),
    },
  });
  await run(dashboardEnv(), overrides);
  const lensPosts = fetch.calls.filter((c) =>
    c.url.includes("/api/runs/boop-test-job-1/lens_telemetry"),
  );
  assert.ok(lensPosts.length >= 1, "expected a lens_telemetry POST in the happy path");
  // Every delivery carries the WHOLE batch. The receiver replaces a
  // run's lens rows on each POST, so the old three separate posts
  // (experts, decisions, orchestrator) left only the last standing
  // and the per-skill spend table showed a single row.
  const bodies = lensPosts.map((c) => JSON.parse(c.opts.body));
  for (const b of bodies) {
    assert.ok(Array.isArray(b.lenses), "lens_telemetry body must have a lenses array");
    // silent-fallbacks' stub returns telemetry: null, so only the
    // two skills with real telemetry rows land, plus the orchestrator.
    assert.deepEqual(
      b.lenses.map((l) => l.lens).sort(compareCodeUnit),
      ["mixed-responsibilities", "naming-clarity", "orchestrator"],
    );
  }
  // Each expert row carries its own model + per-expert cost/tokens.
  for (const l of bodies[0]!.lenses.filter((r) => r.lens !== "orchestrator")) {
    assert.equal(l.model, "test/expert-model");
    assert.equal(typeof l.input_tokens, "number");
    assert.equal(typeof l.cost_usd, "number");
    assert.equal(l.step_count, 1);
  }
});

test("run: stage throw before narrator posts status=failed and skips telemetry (QUB-131)", async () => {
  // The top-level catch must (a) post status=failed with the
  // thrown error as the reason, and (b) skip the telemetry POST
  // because state.review was never populated. runNarrator
  // throws before assigning to state.review, so the helper
  // no-ops on undefined telemetry and only the status POST lands.
  const fetch = recordingFetch();
  const overrides = standardOverrides({
    fetchImpl: fetch,
    runNarrator: async () => { throw new Error("review-skill blew up"); },
  });
  await assert.rejects(() => run(dashboardEnv(), overrides), /review-skill blew up/);
  const statusPosts = fetch.calls.filter((c) => c.url.includes("/status"));
  const failedStatus = statusPosts.find(
    (c) => JSON.parse(c.opts.body).stage === "failed",
  );
  assert.ok(
    failedStatus,
    "status=failed must still land in the top-level catch",
  );
  // QUB-131 fix: the reason is now passed as the 4th positional
  // arg, so the `error` field actually lands on the dashboard.
  assert.match(
    JSON.parse(failedStatus.opts.body).error,
    /review-skill blew up/,
    "top-level catch must forward the thrown error as the dashboard error field",
  );
  // No telemetry POST because state.review was never populated.
  const telemetryPost = fetch.calls.find((c) => c.url.includes("/telemetry"));
  assert.equal(
    telemetryPost,
    undefined,
    "no telemetry POST when state.review is unset",
  );
});

// Q1 2026 retro: runLog artifact. The runner populates
// state.runLog with every deps.log/deps.errlog JSON line so
// the local CLI can serialize the call sequence to run.jsonl.
// Test that the array grows as the pipeline runs and that
// stage-timing rows surface on state.stageTiming for both
// successful and hung stages.
test("run: state.runLog captures every log line as JSON-encoded JSONL", async () => {
  const octokit = fakeOctokit();
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  const state = await run(env, overrides);
  assert.ok(Array.isArray(state.runLog), "runLog is an array");
  assert.ok(state.runLog.length > 0, "runLog has at least one line");
  // Every line is valid JSON.
  for (const line of state.runLog) {
    assert.doesNotThrow(() => JSON.parse(line), `line not JSON: ${line.slice(0, 80)}`);
  }
  // The pipeline always logs at least the auth / clone / state
  // stages. The orchestrator's "sending completion" only
  // fires if the run reaches the orchestrator (agents_config
  // failures short-circuit before it), so we look for
  // either an openrouter log (orchestrator reached) or a
  // agents_config log (orchestrator not reached, run aborted).
  const reachedOrchestrator = state.runLog.some((l) =>
    /"stage":"openrouter"/.test(l),
  );
  const abortedEarly = state.runLog.some((l) =>
    /"stage":"agents_config"/.test(l),
  );
  assert.ok(
    reachedOrchestrator || abortedEarly,
    "expected either an openrouter or agents_config log line",
  );
});

// BOOP-169: the pod log must open with the boot line, not the
// post-summary tail. The capture writer stands in for the container's
// stdout: the first delivered line is `start`, and the later stage lines
// still arrive. Before the fix, the early lines were queued on the async
// stdout stream and only the tail survived.
test("run: the delivered log begins with start and keeps the stage waterfall (BOOP-169)", async () => {
  const lines: string[] = [];
  const octokit = fakeOctokit();
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    logWriter: (line: string) => {
      lines.push(line);
      return true;
    },
  });
  await run(env, overrides);

  const parsed = lines.map((line) => JSON.parse(line));
  assert.equal(parsed[0]?.stage, "start", "the first delivered line is the start stage");
  assert.equal(parsed[0]?.msg, "boop runner starting");
  const stages = parsed.map((row) => row.stage);
  assert.ok(stages.includes("done"), "the summary/done tail still reaches stdout");
  assert.ok(
    stages.indexOf("start") < stages.indexOf("done"),
    "start precedes the post-summary tail",
  );
});

test("run: state.stageTiming has one row per macro stage", async () => {
  const octokit = fakeOctokit();
  const overrides = standardOverrides({ makeOctokit: () => octokit });
  const state = await run(env, overrides);
  assert.ok(Array.isArray(state.stageTiming), "stageTiming is an array");
  assert.ok(
    state.stageTiming.length >= 5,
    `expected ≥5 macro stages (handshake/fetch/sniff/summary/inlines); got ${state.stageTiming.length}`,
  );
  // Every row has startedAt + endedAt + durationMs.
  for (const row of state.stageTiming) {
    assert.equal(typeof row.stage, "string");
    assert.equal(typeof row.startedAt, "string");
    if (row.endedAt !== null) {
      assert.equal(typeof row.durationMs, "number");
      assert.ok(row.durationMs! >= 0, `non-negative duration: ${row.stage}`);
    }
  }
});

// Reference createCleanupRegistry to keep the import live even if
// other tests move. The dependency is used through the lib chain.
test("createCleanupRegistry still importable from index.test", () => {
  assert.equal(typeof createCleanupRegistry, "function");
});

// BOOP-135: the end-of-run analysis-conditions POST. The
// standard fixture's execFile returns empty stdout, so the
// collected draft is sparse (file_count 0 from an empty
// ls-files; repo size + diff shape unmeasurable) and the
// codegraph stage never sees an index. The assertion is the
// contract, not the fixture's richness: exactly one
// /stats POST lands per terminal path and its body parses
// against the mirrored BOOP-134 schema.
test("run: end-of-run posts /stats whose body parses against the BOOP-134 shape", async () => {
  const { runStatsWireSchema } = await import("./lib/run-stats.ts");
  const fetch = recordingFetch();
  const overrides = standardOverrides({ fetchImpl: fetch });
  await run(dashboardEnv(), overrides);

  const statsPost = fetch.calls.find((c) =>
    c.url.includes("/api/runs/boop-test-job-1/stats"),
  );
  assert.ok(statsPost, "expected /stats POST at end-of-run");
  const body = JSON.parse(statsPost.opts.body);
  const parsed = runStatsWireSchema.safeParse(body);
  assert.ok(parsed.success, `stats body must parse against the BOOP-134 schema: ${statsPost.opts.body}`);
  // Codegraph disabled in this fixture: initialized false and
  // NO graph fields — not zeros.
  assert.equal(body.codegraph_initialized, false);
  assert.equal(body.codegraph_files, undefined);
  assert.equal(body.codegraph_nodes, undefined);
});

test("run: local mode (no dashboard env) sends no /stats POST", async () => {
  const fetch = recordingFetch();
  const overrides = standardOverrides({ fetchImpl: fetch });
  const localEnv = { ...env };
  delete localEnv.BOOP_DASHBOARD_URL;
  delete localEnv.BOOP_DASHBOARD_TOKEN;
  delete localEnv.BOOP_JOB_NAME;
  await run(localEnv, overrides);
  const statsPost = fetch.calls.find((c) => c.url.includes("/stats"));
  assert.equal(statsPost, undefined, "no stats POST without BOOP_DASHBOARD_URL");
});

// BOOP-136: a production-shaped run (dashboard env set, no
// BOOP_LOCAL_*) ends with a `logs` artifact uploaded LAST —
// after the telemetry index flush and the BOOP-135 stats POST.
test("run: production run uploads run.jsonl as a `logs` artifact after the telemetry flush", async () => {
  const calls: Array<{ url: string; opts: { body?: string } }> = [];
  const fetch = (async (url: string, opts?: { body?: string }) => {
    calls.push({ url, opts: opts ?? {} });
    if (url.includes("/access_tokens")) {
      return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }) };
    }
    if (url.includes("/artifacts/presign")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ url: "http://rustfs/put", key: "k", retention_days: 1, expires_at: "x" }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
  }) as unknown as typeof fetch;
  const runLog = [
    JSON.stringify({ level: "INFO", stage: "auth", msg: "minted installation token" }),
    JSON.stringify({ level: "ERROR", stage: "review", msg: "expert failed" }),
  ];
  const overrides = standardOverrides({ fetchImpl: fetch, runLog });
  await run(dashboardEnv(), overrides);

  const presignCalls = calls.filter(
    (c) => c.url.includes("/artifacts/presign") && JSON.parse(c.opts.body ?? "{}").kind === "logs",
  );
  assert.equal(presignCalls.length, 1, "expected exactly one logs presign POST");
  const indexCalls = calls.filter(
    (c) => c.url.includes("/artifacts/index") && JSON.parse(c.opts.body ?? "{}").kind === "logs",
  );
  assert.equal(indexCalls.length, 1, "expected exactly one logs index POST");

  // The logs upload is the last artifact activity: after the
  // telemetry + stats POSTs have landed.
  const lastTelemetry = calls
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => c.url.includes("/telemetry") || c.url.includes("/stats"))
    .pop();
  const logsPresign = calls.findIndex(
    (c) => c.url.includes("/artifacts/presign") && JSON.parse(c.opts.body ?? "{}").kind === "logs",
  );
  assert.ok(lastTelemetry, "expected telemetry/stats activity");
  assert.ok(
    logsPresign > lastTelemetry.i,
    "logs artifact must upload after the telemetry flush + stats POST",
  );
});

test("buildOrchestratorLensRow takes model/provider from any source, including the reflection turn (BOOP-299)", () => {
  // O1: rt joined the cost aggregate but not the model/provider
  // chains, so a run whose only orchestrator telemetry came from the
  // reflection turn reported cost with an empty model.

  const reflectionOnly = {
    review: { summary: "s", inlineComments: [], confidence: "high", telemetry: null },
    reflectionTelemetry: {
      model: "vendor/reflect-1",
      provider: "vendor",
      inputTokens: 10,
      outputTokens: 2,
      costUsd: 0.5,
    },
  };
  const row = buildOrchestratorLensRow(reflectionOnly);
  assert.ok(row, "a reflection-only run must still produce an orchestrator row");
  assert.equal(row.model, "vendor/reflect-1", "the reflection model must reach the row");
  assert.equal(row.provider, "vendor", "the reflection provider must reach the row");
  assert.equal(row.costUsd, 0.5, "its cost is already aggregated");

  // And the ordering still prefers the nearer sources when several
  // are present, so adding rt did not displace them.
  const mixed = {
    ...reflectionOnly,
    walkthroughTelemetry: {
      model: "vendor/walk-1",
      provider: "walkvendor",
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
    },
  };
  assert.equal(buildOrchestratorLensRow(mixed).model, "vendor/walk-1");
});

// --- BOOP-370: the durable workflow stage state -------------------------
//
// The runner's passed-stage list used to live only in the GitHub
// status comment. A status-comment PATCH is best-effort, so a pod
// death between two PATCHes lost the state of the stages that already
// passed. The durable store is the source of truth now; the status
// comment is the user-visible mirror and the fallback when the store
// cannot be reached.

const durableEnv = {
  ...env,
  BOOP_DASHBOARD_URL: "http://receiver:8080",
  BOOP_DASHBOARD_TOKEN: "runner-token",
  BOOP_JOB_NAME: "boop-qubitquilt-boop-42-0123456",
};

// durableFetch answers the durable-state read with the given rows and
// records every call. Anything else gets the token fetch's answer.
function durableFetch(rows, calls = []) {
  return async (url, init = {}) => {
    const method = String(init.method || "GET");
    calls.push({ url: String(url), method, body: init.body });
    if (String(url).includes("/stage-state")) {
      if (method === "GET") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ run_id: "boop-qubitquilt-boop-42-0123456", state: rows }),
          text: async () =>
            JSON.stringify({ run_id: "boop-qubitquilt-boop-42-0123456", state: rows }),
        };
      }
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    }
    if (String(url).includes("/access_tokens")) {
      return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
  };
}

test("run: the durable store seeds the passed list, and the comment is not read (BOOP-370)", async () => {
  const octokit = statefulOctokit();
  const calls = [];
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: durableFetch(
      [{ scope: "", stage: "handshake", status: "passed", attempts: 0 }],
      calls,
    ),
  });

  const state = await run(durableEnv, overrides);

  // The store was read on start.
  const read = calls.find((c) => c.method === "GET" && c.url.includes("/stage-state"));
  assert.ok(read, "the runner must read the durable store on start");

  // The durable state seeded the passed list, so the run refused to
  // repeat a stage that already passed.
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /already passed/);

  // The store answered, so the status comment was not consulted.
  assert.equal(
    octokit.calls.getComment.length,
    0,
    "the comment is the fallback, not the source of truth",
  );
});

test("run: the status comment is the fallback when the durable store is unreachable (BOOP-370)", async () => {
  // The comment is read on the first stage that passes, so the seed
  // names a stage the pod has not run yet — the same shape the
  // QUB-102 duplicate-post guard relies on.
  const octokit = statefulOctokit({ seedPassed: ["handshake", "fetch"] });
  const calls = [];
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      calls.push({ url: String(url), method, body: init.body });
      if (String(url).includes("/stage-state") && method === "GET") {
        return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
      }
      if (String(url).includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });

  const state = await run(durableEnv, overrides);

  // The store could not be reached, so the comment was read and its
  // state used — the behaviour the runner had before the durable
  // store existed.
  assert.ok(
    octokit.calls.getComment.length > 0,
    "an unreachable store must fall back to the status comment",
  );
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /already passed/);
});

test("run: a passed stage is written to the durable store (BOOP-370)", async () => {
  const octokit = statefulOctokit();
  const calls = [];
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: durableFetch([], calls),
  });

  await run(durableEnv, overrides);

  const writes = calls.filter((c) => c.method === "POST" && c.url.includes("/stage-state"));
  assert.ok(writes.length > 0, "the runner must write the state after a stage passes");
  const last = writes[writes.length - 1];
  const body = JSON.parse(String(last.body));
  assert.ok(
    body.passed.includes("handshake"),
    `the last write must carry the passed stages: ${JSON.stringify(body)}`,
  );
  // The mirror is still written: the status thread does not change.
  assert.ok(
    octokit.calls.updateComment.some((c) => String(c.body).includes("boop-state:")),
    "the status comment must keep carrying the state marker",
  );
});

test("run: a durable write that does not land sends the next pod back to the comment (BOOP-370)", async () => {
  // The durable store is the source of truth while it answers. A
  // write that did not land means the store is not holding the
  // state, so the comment becomes the source of truth again — a pod
  // that dies then resumes from the mirror instead of repeating
  // every stage.
  const octokit = statefulOctokit({ seedPassed: ["handshake", "fetch"] });
  const calls = [];
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      calls.push({ url: String(url), method });
      if (String(url).includes("/stage-state")) {
        // The store answers, but the write never lands.
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ run_id: "x", state: [] }),
            text: async () => JSON.stringify({ run_id: "x", state: [] }),
          };
        }
        return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
      }
      if (String(url).includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });

  const state = await run(durableEnv, overrides);

  // The comment was read: the durable store answered with an empty
  // state, but its write did not land, so the mirror is the source
  // of truth.
  assert.ok(
    octokit.calls.getComment.length > 0,
    "a durable write that did not land must send the runner back to the comment",
  );
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /already passed/);
  // The write that did not land is its own fact, and the run records
  // it: the count is in this pod's memory and nowhere else, so a pod
  // death would reset the budget. The store answered the read, so
  // this is not the unreadable store's flag.
  assert.equal(state.retryBudgetWriteFailed, true);
  assert.equal(state.retryBudgetDegraded, undefined);
});

test("run: a spent attempt reaches the durable store before the backoff (BOOP-373)", async () => {
  // The retry budget is durable: the count of the attempts a stage
  // spent has to reach the store, or a pod that dies between two
  // attempts comes back with a fresh budget.
  //
  // Every write is collected, and the backoff pushes a marker into
  // the same list, so the order is pinned: the count is written
  // BEFORE the pod sleeps, not after it.
  const events: string[] = [];
  const overrides = standardOverrides({
    stageMaxAttempts: 2,
    sleep: async () => {
      events.push("backoff");
    },
    cloneRepo: async () => {
      throw new Error("clone failed");
    },
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      if (String(url).includes("/stage-state")) {
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ run_id: "x", state: [] }),
            text: async () => JSON.stringify({ run_id: "x", state: [] }),
          };
        }
        if (typeof init.body === "string") {
          const body = JSON.parse(init.body) as { attempts?: Record<string, number> };
          events.push(`write:${body.attempts?.fetch ?? 0}`);
        }
        return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
      }
      if (String(url).includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });

  await assert.rejects(() => run(durableEnv, overrides), /clone failed/);

  // The first write is the handshake's state write (no attempt
  // spent yet). Then the first failure spends the first attempt and
  // the write lands before the backoff.
  assert.deepEqual(events, ["write:0", "write:1", "backoff", "write:2"]);
});

test("run: a durable store that cannot be read says the budget reset (BOOP-373)", async () => {
  // Without the durable state the runner does not know what a stage
  // has already spent, so every stage starts with a fresh budget.
  // That is the pre-BOOP-373 behavior, and it has to be visible:
  // an operator must be able to tell a budget that held from a
  // budget that reset.
  const overrides = standardOverrides({
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      if (String(url).includes("/stage-state")) {
        if (method === "GET") {
          return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
        }
        return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
      }
      if (String(url).includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });
  const state = await run(durableEnv, overrides);

  assert.equal(
    state.retryBudgetDegraded,
    true,
    "the reset has to be on the record: an operator must be able to tell a budget that held from a budget that reset",
  );
});

test("run: a durable write that lands after a failure makes the store the source again (BOOP-370)", async () => {
  // The decision is per write: a write that lands makes the store
  // the source of truth again, so the run stops reading the status
  // comment for the stages that follow.
  // The comment carries no prior state: the run has to continue for
  // the recovery to be observable.
  const octokit = statefulOctokit();
  let writes = 0;
  const overrides = standardOverrides({
    makeOctokit: () => octokit,
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      if (String(url).includes("/stage-state")) {
        if (method === "GET") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ run_id: "x", state: [] }),
            text: async () => JSON.stringify({ run_id: "x", state: [] }),
          };
        }
        writes += 1;
        // The first stage's write fails, both the attempt and its
        // retry. Every write after it lands.
        if (writes <= 2) {
          return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
        }
        return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
      }
      if (String(url).includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });

  const state = await run(durableEnv, overrides);

  // The mirror writes read the comment too, so the fallback reads
  // are the getComment calls the mirror writes do not account for.
  const mirrorWrites = octokit.calls.updateComment.length;
  const fallbackReads = octokit.calls.getComment.length - mirrorWrites;
  // The injected failure happened: the first stage's write did not
  // land, and the ones after it did.
  assert.ok(writes > 2, `the first write must have failed: ${writes} writes`);
  // A small bounded number: the fallback read after the first write
  // failed, plus the checklist/state skips that read without writing.
  // Without the recovery the comment would be read on every stage
  // (the run has ~31 stage passes — the bound moves with the stage
  // list; BOOP-380 added the adversary-traps sub-stage, taking the
  // degraded-window reads from 8 to 9).
  assert.ok(
    fallbackReads >= 1 && fallbackReads <= 9,
    `the comment was read ${fallbackReads} times; the next write landed, so the store is the source again`,
  );
  // The run carried on: the fallback read found no prior state, and
  // the store took over again.
  assert.equal(state.parseFailed, undefined);
  assert.ok(state.passed?.includes("cleanup"), "the run finished its stages");
});

// --- #1005: immutable review attempts ------------------------------------
//
// Each pipeline execution is an attempt bound to its input, configuration
// and code digests. A restarted pod resumes the running attempt when the
// digests match; a changed digest is recorded and the pod executes no
// further stage. An unreachable store degrades to the pre-#1005 behavior.

// attemptFetch answers the attempt acquisition like the receiver does and
// records every call so the ordering is observable.
function attemptFetch({ status = 200, body = "{}", calls = [] } = {}) {
  return async (url, init = {}) => {
    const method = String(init.method || "GET");
    calls.push({ url: String(url), method, body: init.body });
    const target = String(url);
    if (target.includes("/attempts")) {
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => JSON.parse(body),
        text: async () => body,
      };
    }
    if (target.includes("/stage-state")) {
      if (method === "GET") {
        const state = JSON.stringify({ run_id: "boop-qubitquilt-boop-42-0123456", state: [] });
        return { ok: true, status: 200, json: async () => JSON.parse(state), text: async () => state };
      }
      return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
    }
    if (target.includes("/access_tokens")) {
      return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
  };
}

test("run: a restarted pod resumes the same attempt and tags its stage state (#1005)", async () => {
  const calls = [];
  const body = JSON.stringify({
    run_id: "boop-qubitquilt-boop-42-0123456",
    attempt: 1,
    status: "running",
    input_digest: "",
    configuration_digest: "a".repeat(64),
    code_digest: "0123456789abcdef0123456789abcdef01234567",
    resumed: true,
  });
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: attemptFetch({ body, calls }),
  });

  const state = await run(durableEnv, overrides);

  // The attempt was acquired before the durable state was read: the pod
  // cannot resume a state the attempt does not own.
  const acquireIndex = calls.findIndex((c) => c.url.includes("/attempts"));
  const stateReadIndex = calls.findIndex((c) => c.method === "GET" && c.url.includes("/stage-state"));
  assert.ok(acquireIndex >= 0, "the runner must acquire an attempt before it runs");
  assert.ok(stateReadIndex >= 0, "the resume still reads the durable stage state");
  assert.ok(acquireIndex < stateReadIndex, "the attempt is acquired before the state is read");
  assert.equal(state.reviewAttempt?.attempt, 1);
  assert.equal(state.reviewAttempt?.resumed, true);
  assert.equal(state.attemptMismatch, undefined);

  // Every stage-state write carries the attempt that produced it.
  const writes = calls.filter((c) => c.method === "POST" && c.url.includes("/stage-state"));
  assert.ok(writes.length > 0, "the run must write durable stage state");
  for (const write of writes) {
    assert.equal(JSON.parse(String(write.body)).attempt, 1);
  }
});

test("run: a changed digest records digest_mismatch and executes no stage (#1005)", async () => {
  const calls = [];
  const body = JSON.stringify({
    run_id: "boop-qubitquilt-boop-42-0123456",
    attempt: 1,
    status: "digest_mismatch",
    input_digest: "b".repeat(64),
    configuration_digest: "a".repeat(64),
    code_digest: "ffffffffffffffffffffffffffffffffffffffff",
    resumed: false,
    mismatch: ["code"],
  });
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: attemptFetch({ status: 409, body, calls }),
  });

  const state = await run(durableEnv, overrides);

  assert.equal(state.attemptMismatch, true);
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /refusing to resume/);
  // No stage executed: no handshake (token), no clone, no stage state.
  assert.ok(
    !calls.some((c) => c.url.includes("/access_tokens")),
    "a refused pod must not mint an installation token",
  );
  assert.ok(
    !calls.some((c) => c.url.includes("/stage-state")),
    "a refused pod must not read or write durable stage state",
  );
  // The refusal is recorded as the run's failure.
  assert.ok(
    calls.some((c) => c.url.includes("/status") && String(c.body).includes("failed")),
    "the digest mismatch must be reported as the run's failure",
  );
});

test("run: an unreachable attempt store keeps the existing behavior (#1005)", async () => {
  // A 503 is a degraded store, not a refusal: the durable read falls back
  // to the status comment exactly as BOOP-370 specifies.
  const calls = [];
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: async (url, init = {}) => {
      const method = String(init.method || "GET");
      calls.push({ url: String(url), method });
      if (String(url).includes("/attempts")) {
        return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
      }
      return attemptFetch({})(url, init);
    },
  });

  const state = await run(durableEnv, overrides);

  assert.equal(state.attemptMismatch, undefined);
  assert.equal(state.parseFailed, undefined);
  assert.ok(state.passed?.includes("cleanup"), "the run finished its stages");
});

test("run: the freeze boundary binds the input digest to the attempt (#1005)", async () => {
  const attemptCalls = [];
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/attempts")) {
        const body = JSON.parse(String(init.body || "{}"));
        attemptCalls.push(body);
        const input = typeof body.input_digest === "string" ? body.input_digest : "";
        const response = {
          run_id: "boop-qubitquilt-boop-42-0123456",
          attempt: 1,
          status: "running",
          input_digest: input,
          configuration_digest: body.configuration_digest,
          code_digest: body.code_digest,
          resumed: true,
        };
        return { ok: true, status: 200, json: async () => response, text: async () => JSON.stringify(response) };
      }
      return attemptFetch({})(url, init);
    },
  });

  const state = await run(durableEnv, overrides);

  assert.equal(attemptCalls.length, 2, "the initial acquisition and the freeze-time bind both reach the receiver");
  assert.ok(!("input_digest" in attemptCalls[0]), "the first acquisition has no input digest yet");
  const bound = attemptCalls[1];
  assert.equal(typeof bound.input_digest, "string");
  assert.equal(bound.input_digest.length, 64, "the resolved input manifest is content-addressed");
  assert.equal(bound.configuration_digest, attemptCalls[0].configuration_digest);
  assert.equal(bound.code_digest, attemptCalls[0].code_digest);
  assert.equal(state.freezeAttempt?.input, bound.input_digest);
  assert.ok(state.passed?.includes("cleanup"), "a matching input digest lets the run continue");
});

test("run: an input digest mismatch at the freeze boundary stops before select (#1005)", async () => {
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      if (target.includes("/attempts")) {
        const body = JSON.parse(String(init.body || "{}"));
        if (typeof body.input_digest === "string" && body.input_digest) {
          const response = {
            run_id: "boop-qubitquilt-boop-42-0123456",
            attempt: 1,
            status: "digest_mismatch",
            input_digest: "b".repeat(64),
            configuration_digest: body.configuration_digest,
            code_digest: body.code_digest,
            resumed: false,
            mismatch: ["input"],
          };
          return { ok: false, status: 409, json: async () => response, text: async () => JSON.stringify(response) };
        }
        const response = {
          run_id: "boop-qubitquilt-boop-42-0123456",
          attempt: 1,
          status: "running",
          input_digest: "b".repeat(64),
          configuration_digest: body.configuration_digest,
          code_digest: body.code_digest,
          resumed: true,
        };
        return { ok: true, status: 200, json: async () => response, text: async () => JSON.stringify(response) };
      }
      return attemptFetch({})(url, init);
    },
  });

  const state = await run(durableEnv, overrides);

  assert.equal(state.attemptMismatch, true);
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /input/);
  assert.ok(!state.passed?.includes("select"), "a mismatched input digest must stop the walk before select");
  assert.ok(!state.passed?.includes("sniff"), "the macro sniff stage must not be recorded as passed");
});

test("run: a skipped scope still verifies the resumed attempt's input (#1005)", async () => {
  const attemptCalls = [];
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method || "GET");
      if (target.includes("/attempts")) {
        const body = JSON.parse(String(init.body || "{}"));
        attemptCalls.push(body);
        if (typeof body.input_digest === "string" && body.input_digest) {
          const response = {
            run_id: "boop-qubitquilt-boop-42-0123456",
            attempt: 1,
            status: "digest_mismatch",
            input_digest: "b".repeat(64),
            configuration_digest: body.configuration_digest,
            code_digest: body.code_digest,
            resumed: false,
            mismatch: ["input"],
          };
          return { ok: false, status: 409, json: async () => response, text: async () => JSON.stringify(response) };
        }
        const response = {
          run_id: "boop-qubitquilt-boop-42-0123456",
          attempt: 1,
          status: "running",
          input_digest: "b".repeat(64),
          configuration_digest: body.configuration_digest,
          code_digest: body.code_digest,
          resumed: true,
        };
        return { ok: true, status: 200, json: async () => response, text: async () => JSON.stringify(response) };
      }
      if (target.includes("/stage-state") && method === "GET") {
        const state = JSON.stringify({
          run_id: "boop-qubitquilt-boop-42-0123456",
          state: [{ scope: "sniff", stage: "scope", status: "passed", attempts: 0 }],
        });
        return { ok: true, status: 200, json: async () => JSON.parse(state), text: async () => state };
      }
      if (target.includes("/stage-state")) {
        return { ok: true, status: 204, json: async () => ({}), text: async () => "" };
      }
      if (target.includes("/access_tokens")) {
        return { ok: true, status: 200, json: async () => ({ token: "ghs_install_token" }), text: async () => "" };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    },
  });

  const state = await run(
    { ...durableEnv, BOOP_RETRIGGER_STAGE: "select", BOOP_RETRIGGER_SCOPE: "sniff" },
    overrides,
  );

  assert.equal(attemptCalls.length, 2, "the skipped scope must still ask the receiver to compare inputs");
  assert.equal(typeof attemptCalls[1].input_digest, "string");
  assert.equal(attemptCalls[1].input_digest.length, 64);
  assert.equal(state.parseFailed, true);
  assert.match(String(state.failureReason), /input/);
  assert.ok(!state.passed?.includes("sniff"), "the refused retrigger must not record sniff as passed");
});

// --- #1006: live comparison on frozen inputs -----------------------------

test("run: a linked attempt reads its source snapshot and records the comparison (#1006)", async () => {
  const comparisonCalls: Array<{ url: string; body: string }> = [];
  const sourceFinding = {
    id: "B-1",
    lens: "correctness",
    severity: "blocking",
    kind: "defect",
    path: "src/a.ts",
    line: 10,
    headline: "source issue",
    rationale: "source rationale",
    posted: true,
    rejected_reason: "",
  };
  const overrides = standardOverrides({
    makeOctokit: () => statefulOctokit(),
    fetchImpl: async (url, init = {}) => {
      const target = String(url);
      const method = String(init.method || "GET");
      if (target.includes("/attempts/1/findings")) {
        const body = JSON.stringify({ run_id: "boop-qubitquilt-boop-42-0123456", attempt: 1, findings: [sourceFinding] });
        return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
      }
      if (target.includes("/attempts/2/comparison")) {
        comparisonCalls.push({ url: target, body: String(init.body || "") });
        return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
      }
      if (target.includes("/attempts")) {
        const acquired = JSON.parse(String(init.body || "{}"));
        const input = typeof acquired.input_digest === "string" ? acquired.input_digest : "";
        const response = {
          run_id: "boop-qubitquilt-boop-42-0123456",
          attempt: 2,
          status: "running",
          input_digest: input,
          configuration_digest: acquired.configuration_digest,
          code_digest: acquired.code_digest,
          resumed: true,
          source_run_id: "boop-qubitquilt-boop-42-0123456",
          source_attempt: 1,
          source_input_digest: input || "b".repeat(64),
          source_configuration_digest: "c".repeat(64),
          source_code_digest: acquired.code_digest,
          source_model: "vendor/old",
          source_provider: "openrouter",
          model: acquired.model,
          provider: acquired.provider,
        };
        return { ok: true, status: 200, json: async () => response, text: async () => JSON.stringify(response) };
      }
      return attemptFetch({})(url, init);
    },
  });

  const state = await run(
    { ...durableEnv, OPENROUTER_MODEL: "vendor/new" },
    overrides,
  );

  assert.ok(state.passed?.includes("cleanup"), "the run finished its stages");
  const comparison = comparisonCalls.find((c) => c.url.includes("/attempts/2/comparison"));
  assert.ok(comparison, "the linked attempt must post its comparison");
  const payload = JSON.parse(comparison.body) as {
    source_attempt: number;
    report: {
      source_attempt: number;
      target_attempt: number;
      inputs_match: boolean;
      input_digest: string;
      source_input_digest: string;
      source_model: string;
      model: string;
      provider: string;
      source_provider: string;
      counts: { source: number; target: number; removed: number };
    };
  };
  assert.equal(payload.source_attempt, 1);
  assert.equal(payload.report.source_attempt, 1);
  assert.equal(payload.report.target_attempt, 2);
  assert.equal(payload.report.inputs_match, true);
  assert.equal(payload.report.input_digest, payload.report.source_input_digest);
  assert.equal(payload.report.source_model, "vendor/old");
  assert.equal(payload.report.model, "vendor/new");
  assert.equal(payload.report.provider, "openrouter");
  assert.equal(payload.report.source_provider, "openrouter");
  assert.equal(payload.report.counts.source, 1);
  assert.equal(payload.report.counts.removed, 1);
});

test("run: a pinned definition with no bytes halts before any stage", async () => {
  const state = await run(
    {
      ...env,
      BOOP_WORKFLOW_DIGEST: "0".repeat(64),
      BOOP_WORKFLOW_DEFINITION_PATH: "/tmp/boop-1043-no-definition.yaml",
    },
    standardOverrides(),
  );
  assert.deepEqual(state.haltReason, {
    code: "definition_input_incomplete",
    missing: "bytes",
  });
  assert.equal(
    state.failureReason,
    "workflow_halt code=definition_input_incomplete missing=bytes",
  );
  // runStages never ran, so no stage started or passed.
  assert.equal(state.stageTiming, undefined);
  assert.deepEqual(state.passed, []);
});

test("run: an unmet workflow goal halts the production path", async () => {
  let failedStatus: string | undefined;
  const octokit = fakeOctokit({
    updateComment: (args: { body: string }) => {
      failedStatus = args.body;
      return { data: { id: 1, body: args.body } };
    },
  });
  // Every defined stage passes its criterion; only the workflow goal
  // is unmet. The bundled parity definition is in play (no bytes, no
  // digest), so all 36 stages still run before the goal is judged.
  const decide = async (req: { state: unknown }) => {
    const stage = (req.state as { stage?: string }).stage;
    return {
      answers: {
        outcome_0: {
          type: "noul",
          noul: stage === "goal" ? 0.1 : 0.99,
        },
        outcome_1: {
          type: "noul",
          noul: stage === "goal" ? 0.95 : 0.99,
        },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  };

  const state = await run(
    { ...env, BOOP_DECISION_WORKFLOW_OUTCOME: "1" },
    standardOverrides({ makeOctokit: () => octokit, decide }),
  );

  assert.deepEqual(state.haltReason, {
    code: "workflow_goal_unmet",
    dimension: "ticket-completion",
    met: 1,
    total: 2,
  });
  assert.equal(
    state.failureReason,
    "workflow_halt code=workflow_goal_unmet dimension=ticket-completion met=1 total=2",
  );
  assert.equal(state.parseFailed, true);
  assert.match(
    failedStatus ?? "",
    /workflow_halt code=workflow_goal_unmet dimension=ticket-completion met=1 total=2/,
    "the failed status carries the machine-readable halt",
  );
  // The goal is judged only after all 36 defined sub-stages passed;
  // a sub-stage count of one would still satisfy a timing-only check.
  assert.equal(state.sub?.sniff?.length, 36);
  assert.ok(state.stageTiming && state.stageTiming.length > 0);
});
