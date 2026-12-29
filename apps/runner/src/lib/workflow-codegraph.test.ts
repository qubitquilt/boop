import { test } from "node:test";
import assert from "node:assert/strict";

import {
  STAGES,
  REVIEW_SUB_STAGES,
  statusStageFor,
  checklistUpdatesForStage,
  checkpointSubStage,
} from "./workflow.ts";
import { affectedTestsMessage } from "./setup.ts";
import { buildAgentTools } from "./tools.ts";
import { selectRuleBindings } from "./rules/rules.ts";
import type { Ctx } from "../types.ts";
import { recordingDeps, fakeOctokit, fakeCtx, fakeReview, scopeOf, rulesDeps, toolName, promptAdvertises, tokenadeIndexDeps, GIT_SYMBOLS, runStructuralContext, productionRunnerCtx, LEARNINGS_DOC, runLearnings, runReflectionStage, runMinedRulesMinerStage } from "./workflow_test_helpers.ts";
import { compareCodeUnit } from "./strings.ts";


test("code-graph sub-stage gates open even when it cannot run", async () => {
  // A gate failure short-circuits the run, so an optional stage
  // must never report one.
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph");
  const deps = tokenadeIndexDeps({ present: false });
  const gate = await stage.gate({}, { ...fakeCtx, featureFlags: {} }, deps);
  assert.equal(gate.ok, true, "gate must not fail on an optional stage");
});

test("learnings sub-stage gates open even when it cannot run", async () => {
  // A gate failure short-circuits the run. "Flag off" and "no
  // document yet" are states of the world, not failures.
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "learnings");
  const gate = await stage.gate({}, { ...fakeCtx, featureFlags: {} }, recordingDeps());
  assert.equal(gate.ok, true, "gate must not fail on an optional stage");
});

test("learnings injects a TOC and never the body", async () => {
  const { ctx, state } = await runLearnings(
    {},
    { body: LEARNINGS_DOC, revision: 4 },
  );
  assert.match(ctx.learningsBlock, /- Build & test \(L1-L7\)/);
  assert.match(ctx.learningsBlock, / {2}- TypeScript \(L5-L7\)/);
  // The load-bearing assertion for the whole feature.
  assert.doesNotMatch(ctx.learningsBlock, /BOOP_TEST_DATABASE_URL/);
  assert.doesNotMatch(ctx.learningsBlock, /bun test src/);
  assert.equal(state.learnings.revision, 4);
  assert.equal(state.learnings.body, LEARNINGS_DOC);
});

test("learnings seeds the document to disk before dispatch (BOOP-299)", async () => {
  // Regression: the prompt tells every expert to read ranges out of
  // this path, and the experts run before the reflection turn. If
  // the seed only happens there, the first `read_learnings` call is
  // an ENOENT on a fresh workspace — or, worse, a stale read on a
  // reused one.
  const { ctx, files, dirs } = await runLearnings(
    {},
    { body: LEARNINGS_DOC, revision: 4 },
  );
  assert.equal(files.get("/work/.boop/learnings.md"), LEARNINGS_DOC);
  assert.deepEqual(dirs, ["/work/.boop"]);
  // The reader is advertised only because the seed succeeded.
  assert.equal(ctx.learningsAvailable, true);
});

test("learnings seeds an empty file when the repo has no document", async () => {
  // A 404 is the normal state of a repo nobody has reviewed yet. The
  // file must still exist, or the very first expert read fails.
  const { ctx, state, files } = await runLearnings({}, null);
  assert.equal(files.get("/work/.boop/learnings.md"), "");
  assert.equal(state.learnings.revision, 0);
  assert.equal(state.learnings.body, "");
  assert.equal(ctx.learningsAvailable, true);
  // Nothing to show, so nothing rendered.
  assert.equal(ctx.learningsBlock, undefined);
});

test("learnings skips the block and the reader when the seed fails", async () => {
  // Cannot promise a readable file we failed to write. A block plus
  // a broken reader is worse than neither.
  const { ctx, state } = await runLearnings({}, { body: LEARNINGS_DOC, revision: 4 }, {
    writeFile: async () => {
      throw new Error("EROFS: read-only file system");
    },
  });
  assert.equal(ctx.learningsBlock, undefined);
  assert.equal(ctx.learningsAvailable, undefined);
  assert.equal(state.learnings, undefined);
});

test("learnings no-ops silently when the flag is off", async () => {
  const { ctx, state, files } = await runLearnings({ featureFlags: {} });
  assert.equal(ctx.learningsBlock, undefined);
  assert.equal(ctx.learningsAvailable, undefined);
  assert.equal(state.learnings, undefined);
  // Nothing fetched, nothing written, no reader advertised.
  assert.equal(files.size, 0);
});

test("the seeded document reaches the tool buildAgentTools registers (BOOP-299)", async () => {
  // The stage→tool handoff, end to end. The sub-stage sets
  // ctx.learningsAvailable and writes the file; buildAgentTools
  // reads those same two fields to register the reader. Until now
  // the two sides agreed only by a shared path LITERAL, so a rename
  // on either side would leave both suites green while every expert
  // read failed.
  //
  // Seeded over a STALE file deliberately: a run whose workspace was
  // reused must serve the document just fetched, not the copy left
  // behind by the previous run.
  const { ctx, deps } = await runLearnings(
    {},
    { body: LEARNINGS_DOC, revision: 4 },
    {},
    { "/work/.boop/learnings.md": "# STALE COPY FROM A PREVIOUS RUN\n" },
  );
  const { buildAgentTools } = await import("./tools.ts");
  const tools = buildAgentTools(ctx, deps as never) as Array<{
    function?: { name?: string; inputSchema: { shape: Record<string, unknown> }; execute: (a: Record<string, unknown>) => Promise<unknown> };
  }>;
  const read = tools.find((t) => t.function?.name === "read_learnings");
  assert.ok(read, "the seeded document must produce a registered reader");
  const out = (await read.function!.execute({ from: 1, to: 3 })) as { lines: string };
  // Lines 1-3 of the document JUST FETCHED — not the stale copy the
  // fixture seeded the workspace with.
  assert.equal(out.lines, "# Build & test\n\n- the Go receiver suite needs Postgres at BOOP_TEST_DATABASE_URL");
});

test("mined-rules-miner counts a landed write with an unreadable answer as landed", async () => {
  // The receiver accepted the write; its answer was not JSON. The
  // rule EXISTS and the runner cannot name it. Counting that as
  // "failed" would tell the operator a rule was lost when it was
  // written — and the next run would mine and write it again.
  const { logs, errs, posts } = await runMinedRulesMinerStage(
    JSON.stringify({
      candidates: [{ rule_body: "## Rule: validate lengths", source_prs: [7], confidence: 0.8 }],
    }),
    201,
    "not json",
  );
  assert.equal(posts.length, 1, "the candidate was written once");
  const summary = logs.find((l) => l.stage === "mined-rules-miner");
  assert.ok(summary, "the stage logged its counts");
  assert.equal(summary.extra?.identified, 0, "no id was learned");
  assert.equal(summary.extra?.unidentified, 1, "the write landed without an id");
  assert.equal(summary.extra?.landed, 1, "the write landed");
  assert.equal(summary.extra?.failed, 0, "a landed write is not a failed one");
  // The operator-facing line: no "did not land" error for a write
  // that landed.
  assert.equal(
    errs.filter((e) => e.msg.includes("did not land")).length,
    0,
    "a landed write must not be reported as lost",
  );
});

test("mined-rules-miner counts an identified write as identified", async () => {
  const { logs, errs } = await runMinedRulesMinerStage(
    JSON.stringify({
      candidates: [{ rule_body: "## Rule: validate lengths", source_prs: [7], confidence: 0.8 }],
    }),
    201,
    JSON.stringify({ id: 42 }),
  );
  const summary = logs.find((l) => l.stage === "mined-rules-miner");
  assert.equal(summary?.extra?.identified, 1);
  assert.equal(summary?.extra?.unidentified, 0);
  assert.equal(summary?.extra?.landed, 1);
  assert.equal(summary?.extra?.failed, 0);
  assert.equal(errs.length, 0);
});

test("mined-rules-miner counts a write that did not land as failed", async () => {
  const { logs, errs } = await runMinedRulesMinerStage(
    JSON.stringify({
      candidates: [{ rule_body: "## Rule: validate lengths", source_prs: [7], confidence: 0.8 }],
    }),
    500,
    "",
  );
  const summary = logs.find((l) => l.stage === "mined-rules-miner");
  assert.equal(summary?.extra?.identified, 0);
  assert.equal(summary?.extra?.unidentified, 0);
  assert.equal(summary?.extra?.landed, 0);
  assert.equal(summary?.extra?.failed, 1, "the write did not land");
  assert.equal(
    errs.filter((e) => e.msg.includes("did not land")).length,
    1,
    "a write that did not land is reported",
  );
});

test("reflection survives a 409 from a concurrent run's curation", async () => {
  // The losing race is the normal outcome when two reviews of one
  // repo finish their reflection turns together. It must be logged
  // and absorbed: the stored document is the sibling run's, and the
  // review that just posted is unaffected either way.
  const posts: Array<{ status: number }> = [];
  const deps = recordingDeps({
    fetchImpl: async () => {
      posts.push({ status: 409 });
      return { status: 409, text: async () => "learnings document was updated by another run" };
    },
  });
  const ctx = {
    ...fakeCtx,
    learningsFile: "/work/.boop/learnings.md",
    dashboardUrl: "https://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-qubitquilt-boop-1-aaaaaaa",
  };
  const state = {
    learnings: { body: LEARNINGS_DOC, revision: 4 },
    review: fakeReview(),
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "reflection");
  await stage.run(
    ctx,
    deps,
    {
      runReflection: async () => ({
        ran: true,
        changed: true,
        lines: 9,
        body: "# Build & test\n\n- a new fact\n",
        telemetry: null,
      }),
    },
    state,
  );
  // It attempted exactly one write and did not throw.
  assert.equal(posts.length, 1);
  assert.equal(state.parseFailed, undefined, "a 409 must not fail the run");
});

test("the reflection POST payload matches the receiver's request struct (BOOP-299)", async () => {
  // The wire contract agrees by JSON tags in two languages. A rename
  // on either side passes both suites while every write fails to
  // decode, so pin the keys the runner emits. The receiver side is
  // pinned by learnings_test.go's DisallowUnknownFields cases.
  let body: unknown;
  const deps = recordingDeps({
    fetchImpl: async (_url: string, init: { body?: string }) => {
      body = JSON.parse(init.body ?? "{}");
      return { status: 204, text: async () => "" };
    },
  });
  const { postRepoLearnings } = await import("./dashboard.ts");
  await postRepoLearnings(
    "# Build\n",
    7,
    {
      dashboardUrl: "https://boop-receiver:8080",
      dashboardToken: "secret",
      jobName: "boop-qubitquilt-boop-1-aaaaaaa",
    } as never,
    deps as never,
  );
  assert.deepEqual(Object.keys(body as object).sort(compareCodeUnit), ["base_revision", "body"]);
  assert.deepEqual(body, { body: "# Build\n", base_revision: 7 });
});

test("an empty document is written through, not swallowed (BOOP-299)", async () => {
  // The fix this pins: an empty body is a legitimate write. A
  // reflection turn that prunes every section leaves an empty
  // document, and refusing to send it leaves the stale content in
  // place forever while every future run keeps rendering its TOC.
  // Every other write test posts a non-empty body, so re-adding the
  // old length guard would pass the whole suite.
  let body: unknown;
  const deps = recordingDeps({
    fetchImpl: async (_url: string, init: { body?: string }) => {
      body = JSON.parse(init.body ?? "{}");
      return { status: 204, text: async () => "" };
    },
  });
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings(
    "",
    9,
    {
      dashboardUrl: "https://boop-receiver:8080",
      dashboardToken: "secret",
      jobName: "boop-qubitquilt-boop-1-aaaaaaa",
    } as never,
    deps as never,
  );
  assert.equal(outcome, "written");
  assert.deepEqual(body, { body: "", base_revision: 9 });
});

test("an oversize document is refused before it reaches the receiver (BOOP-299)", async () => {
  // LEARNINGS_MAX_LINES bounds lines, not bytes. The receiver caps
  // the body at 1 MiB, so a document of long lines would be rejected
  // there while this side reported success. Refused here so the
  // failure is named instead of arriving as a bare 413.
  const posts: unknown[] = [];
  const errors: string[] = [];
  const deps = recordingDeps({
    errlog: (_s: string, m: string) => errors.push(m),
    fetchImpl: async (_url: string, init: { body?: string }) => {
      posts.push(init.body);
      return { status: 204, text: async () => "" };
    },
  });
  const { postRepoLearnings, REPO_LEARNINGS_MAX_BYTES } = await import("./dashboard.ts");
  const huge = "a".repeat(REPO_LEARNINGS_MAX_BYTES + 1);
  const outcome = await postRepoLearnings(
    huge,
    1,
    {
      dashboardUrl: "https://boop-receiver:8080",
      dashboardToken: "secret",
      jobName: "boop-qubitquilt-boop-1-aaaaaaa",
    } as never,
    deps as never,
  );
  assert.equal(outcome, "failed");
  assert.equal(posts.length, 0, "nothing may be sent when the payload is over the cap");
  assert.ok(
    errors.some((m) => m.includes("byte cap")),
    `expected a byte-cap line; got ${JSON.stringify(errors)}`,
  );
});

test("a failed write is reported, not logged as written (BOOP-299)", async () => {
  // The silent-failure path: postWithRetry reduces every failure to a
  // log line, so a stage that logs "written" unconditionally reports
  // success while the document never moved.
  const errors: string[] = [];
  const deps = recordingDeps({
    errlog: (_s: string, m: string) => errors.push(m),
    fetchImpl: async () => ({ status: 500, text: async () => "store error" }),
  });
  const ctx = {
    ...fakeCtx,
    learningsFile: "/work/.boop/learnings.md",
    dashboardUrl: "https://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-qubitquilt-boop-1-aaaaaaa",
  };
  const state = {
    learnings: { body: LEARNINGS_DOC, revision: 4 },
    review: fakeReview(),
  };
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "reflection");
  await stage.run(
    ctx,
    deps,
    {
      runReflection: async () => ({
        ran: true,
        changed: true,
        lines: 9,
        body: "# Build & test\n\n- a new fact\n",
        telemetry: null,
      }),
    },
    state,
  );
  assert.ok(
    deps.calls.log.every((l: { msg: string }) => !l.msg.includes("document written")),
    "a failed write must not log as written",
  );
  assert.ok(
    errors.some((m) => m.includes("did not land")),
    `expected a failure line; got ${JSON.stringify(errors)}`,
  );
});

test("reflection writes the document back only when the turn changed it", async () => {
  const { posts } = await runReflectionStage(
    {},
    { changed: true, body: "# Build & test\n\n- a new fact\n" },
  );
  assert.equal(posts.length, 1);
  assert.equal(
    posts[0].url,
    "https://boop-receiver:8080/api/runs/boop-qubitquilt-boop-1-aaaaaaa/learnings",
  );
  assert.equal(posts[0].init.headers["X-BOOP-Runner-Token"], "secret");
  // The revision the READ was taken at, so a concurrent run's
  // curation wins rather than being overwritten.
  assert.deepEqual(JSON.parse(posts[0].init.body), {
    body: "# Build & test\n\n- a new fact\n",
    base_revision: 4,
  });
});

test("reflection skips the write when the turn changed nothing", async () => {
  // The exit criterion: "a run that changes nothing skips the
  // write". Most PRs teach a repository nothing.
  const { posts } = await runReflectionStage({}, { changed: false, body: LEARNINGS_DOC });
  assert.equal(posts.length, 0);
});

test("reflection skips the write when the turn did not run", async () => {
  const { posts } = await runReflectionStage(
    {},
    { ran: false, changed: true, body: "# rewritten\n" },
  );
  assert.equal(posts.length, 0);
});

test("reflection no-ops when no document was seeded", async () => {
  const { posts } = await runReflectionStage({ learnings: undefined });
  assert.equal(posts.length, 0);
});

test("reflection sub-stage gates open even when it cannot run", async () => {
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "reflection");
  const gate = await stage.gate({}, { ...fakeCtx }, recordingDeps());
  assert.equal(gate.ok, true, "gate must not fail on an optional stage");
});

test("code-graph sets ctx.tokenadeIndexBlock and state.tokenadeIndexBriefing", async () => {
  const { ctx, state } = await runStructuralContext({ featureFlags: { code_graph: true } });
  assert.ok(ctx.tokenadeIndexBlock, "expected a rendered block");
  assert.match(ctx.tokenadeIndexBlock, /src\/lib\/git\.ts/);
  assert.equal(state.tokenadeIndexBriefing.symbolCount, 1);
  assert.equal(state.tokenadeIndexBriefing.text, ctx.tokenadeIndexBlock);
});

test("code-graph runs with a production-shaped config (BOOP-396)", async () => {
  const deps = tokenadeIndexDeps({
    symbols: {
      ...GIT_SYMBOLS,
      "impact:src/lib/git.ts": {
        dependents: ["src/lib/git.test.ts", "src/lib/workflow.ts"],
      },
    },
  });
  const ctx = productionRunnerCtx();
  const state = {};
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;

  await stage.run(ctx, deps, {}, state);

  assert.equal(ctx.scope?.range, `main...${ctx.prHeadSha}`);
  assert.ok(ctx.tokenadeIndexBlock, "the structural briefing must render without ctx.paths or ctx.diffRange");
  assert.match(ctx.tokenadeIndexBlock, /src\/lib\/git\.ts/);
  assert.deepEqual(state.affectedTests, ["src/lib/git.test.ts"]);
  assert.ok(
    deps.calls.log.some((line) => line.stage === "code-graph" && line.msg === "briefing rendered"),
    "the code-graph stage must be visible in the run log",
  );
});

test("code-graph no-ops silently when the flag is off", async () => {
  const { ctx, state } = await runStructuralContext({ featureFlags: {} });
  assert.equal(ctx.tokenadeIndexBlock, undefined);
  assert.equal(state.tokenadeIndexBriefing, undefined);
});

test("code-graph no-ops silently when ctx has no flags at all", async () => {
  const { ctx } = await runStructuralContext({});
  assert.equal(ctx.tokenadeIndexBlock, undefined);
});

test("code-graph logs its no-index skip with a production-shaped config (BOOP-396)", async () => {
  const deps = tokenadeIndexDeps({ present: false });
  const ctx = productionRunnerCtx();
  const state = {};
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;

  await stage.run(ctx, deps, {}, state);

  assert.equal(ctx.tokenadeIndexBlock, undefined);
  assert.equal(state.affectedTests, undefined);
  const skip = deps.calls.log.find(
    (line) => line.stage === "code-graph" && line.msg === "no index; skipping structural queries",
  );
  assert.ok(skip, "a repo without an index must log its skip visibly");
  assert.equal(skip.extra.dir, "/work/repo");
});

// 2026-10-23 review (O1): the lookup's precedence was untested, and
// the recording deps set deps.paths to the same "/work/repo" the
// production context carries — so the production-shaped tests could
// not tell which arm resolved. The no-index skip log names the
// resolved directory, which makes it the observation point for the
// arms: deps.paths wins, ctx.paths is the middle arm (re-review #2,
// O1 — it never won in a test before), and ctx.repoDir is the last
// resort.
test("the code-graph repoDir lookup prefers deps.paths, then ctx.repoDir", async () => {
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;

  // deps.paths wins even when the context carries a different directory.
  const depsA = tokenadeIndexDeps({ present: false });
  depsA.paths = { repoDir: "/from/deps", configSrc: "", netrc: "", gitconfig: "" };
  const stateA = {};
  await stage.run(
    { ...fakeCtx, paths: { repoDir: "/from/ctx-paths" }, repoDir: "/from/ctx", featureFlags: { code_graph: true } } as Ctx,
    depsA,
    {},
    stateA,
  );
  const skipA = depsA.calls.log.find(
    (line) => line.stage === "code-graph" && line.msg === "no index; skipping structural queries",
  );
  assert.ok(skipA, "the no-index skip must fire so the resolved directory is observable");
  assert.equal(skipA.extra.dir, "/from/deps");

  // No deps.paths → ctx.repoDir is the last resort (a hand-built
  // context without the orchestrator's wiring).
  const depsB = tokenadeIndexDeps({ present: false }) as typeof depsA;
  delete (depsB as { paths?: unknown }).paths;
  const stateB = {};
  await stage.run(
    { ...fakeCtx, paths: undefined, repoDir: "/from/ctx", featureFlags: { code_graph: true } } as Ctx,
    depsB,
    {},
    stateB,
  );
  const skipB = depsB.calls.log.find(
    (line) => line.stage === "code-graph" && line.msg === "no index; skipping structural queries",
  );
  assert.ok(skipB, "the no-index skip must fire so the resolved directory is observable");
  assert.equal(skipB.extra.dir, "/from/ctx");

  // Re-review #2 (O1): the middle arm never won in a test — the
  // helper documents three arms, the test above teaches two. deps.paths
  // absent, ctx.paths present and disagreeing with ctx.repoDir: the
  // middle arm must win, which is the only observation that pins the
  // ordering between arms 2 and 3.
  const depsC = tokenadeIndexDeps({ present: false }) as typeof depsA;
  delete (depsC as { paths?: unknown }).paths;
  const stateC = {};
  await stage.run(
    { ...fakeCtx, paths: { repoDir: "/from/ctx-paths" }, repoDir: "/from/ctx", featureFlags: { code_graph: true } } as Ctx,
    depsC,
    {},
    stateC,
  );
  const skipC = depsC.calls.log.find(
    (line) => line.stage === "code-graph" && line.msg === "no index; skipping structural queries",
  );
  assert.ok(skipC, "the no-index skip must fire so the resolved directory is observable");
  assert.equal(skipC.extra.dir, "/from/ctx-paths");
});

test("the code-graph stage logs its no-repoDir skip instead of returning quietly", async () => {
  // 2026-10-23 review (F2) made the missing-directory exit visible;
  // this test is what catches its revert (re-review #2, F2: reverting
  // the log line used to keep the suite green). With no repoDir
  // reachable from any arm, the stage must say why and stop — no
  // scope fetch, no index stat, no briefing, no state.
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "code-graph")!;
  const deps = tokenadeIndexDeps({ present: false });
  delete (deps as { paths?: unknown }).paths;
  const state = {};
  await stage.run(
    { ...fakeCtx, paths: undefined, repoDir: undefined, featureFlags: { code_graph: true } } as Ctx,
    deps,
    {},
    state,
  );
  const skip = deps.calls.log.find(
    (line) => line.stage === "code-graph" && line.msg === "no repo directory; skipping structural queries",
  );
  assert.ok(skip, "the no-repoDir skip must be logged — a silent exit reads as a clean one");
  assert.deepEqual(state, {}, "the skipped stage must leave no state behind");
});

test("code-graph no-ops when neither the scope nor the coordinates yield a range", async () => {
  // BOOP-358: the range comes from the review scope, and from the
  // coordinates when there is no scope. With neither there is nothing
  // to read, and the stage no-ops.
  const { ctx } = await runStructuralContext({
    featureFlags: { code_graph: true },
    diffRange: undefined,
    prBaseRef: "",
    prHeadSha: "",
  });
  assert.equal(ctx.tokenadeIndexBlock, undefined);
});
