// BOOP-124: the structured summary artifact is assembled from
// what the run already computed, and every read failure degrades
// rather than throws — the artifact must not fail a review that
// already happened.

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildSummaryArtifact } from "./summary_artifact.ts";
import { loadConfig } from "./config.ts";

function makeDeps(over: Record<string, unknown> = {}) {
  return {
    execFile: (async (_bin: string, args: string[]) => {
      if (args.includes("--name-only")) {
        return { stdout: "src/lib/a.ts\nsrc/lib/b.go\n", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    }) as never,
    paths: { repoDir: "/work/repo" },
    log: () => {},
    errlog: () => {},
    ...over,
  } as unknown as Parameters<typeof buildSummaryArtifact>[2];
}

function makeCtx(over: Record<string, unknown> = {}) {
  return {
    repoDir: "/work/repo",
    diffRange: "main...abc",
    prHeadSha: "abc1234",
    ...over,
  } as unknown as Parameters<typeof buildSummaryArtifact>[1];
}

test("buildSummaryArtifact serializes a degraded classification (BOOP-456)", async () => {
  // degraded rides the round-trip: presence is the signal, absence
  // means healthy. The short-circuit's `degraded === true` disjunct
  // is dead without this field surviving the artifact POST.
  const su = await buildSummaryArtifact(
    { classification: { type: "bug_fix", confidence: "high", degraded: true } } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.deepEqual(su.classification, { type: "bug_fix", confidence: "high", degraded: true });
  // A healthy classification carries no degraded field.
  const healthy = await buildSummaryArtifact(
    { classification: { type: "bug_fix", confidence: "high" } } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.deepEqual(healthy.classification, { type: "bug_fix", confidence: "high" });
  assert.equal("degraded" in (healthy.classification ?? {}), false, "healthy must not carry a degraded field");
});

test("buildSummaryArtifact assembles the run's computed facts", async () => {
  const state = {
    review: {
      summary: "## Review\nThe table.",
      confidence: "high",
      coverageGaps: ["expert api-design skipped: no lens file mapped"],
    },
    classification: { type: "bug_fix", confidence: "high" },
    lensTelemetry: [
      { lens: "economy" },
      { lens: "correctness" },
      { lens: "decisions:narrator-confidence" }, // BOOP-90 rows are not lenses
    ],
    dispatchedExperts: ["economy", "correctness", "security"],
    failedExperts: [{ name: "security", err: new Error("5xx") }],
    findings: [
      { severity: "high" },
      { severity: "high" },
      { severity: "info" },
    ],
    coverageGaps: ["missing fixtures"],
  };
  const su = await buildSummaryArtifact(state as never, makeCtx(), makeDeps());
  assert.equal(su.head_sha, "abc1234");
  assert.equal(su.verdict, "high");
  assert.deepEqual(su.classification, { type: "bug_fix", confidence: "high" });
  assert.equal(su.narrative, "## Review\nThe table.");
  assert.deepEqual(su.lenses, { run: ["economy", "correctness"], failed: ["security"], skipped: [] });
  assert.deepEqual(su.findings_by_severity, { high: 2, info: 1 });
  assert.deepEqual(su.files_touched, ["src/lib/a.ts", "src/lib/b.go"]);
  // state.review.coverageGaps (what the narrator actually saw)
  // wins over the mirror.
  assert.deepEqual(su.coverage_gaps, ["expert api-design skipped: no lens file mapped"]);
  assert.deepEqual(su.failed_experts, [{ name: "security", err: "5xx" }]);
});

test("a failed attempt's spend row does not count as a lens that ran", async () => {
  // The failed expert's cost lands in lensTelemetry marked failed.
  // The run list means "contributed to the review" — the failed
  // list carries the expert that did not.
  const state = {
    lensTelemetry: [
      { lens: "economy" },
      { lens: "scenario-walk", failed: true },
    ],
    dispatchedExperts: ["economy", "scenario-walk"],
    failedExperts: [{ name: "scenario-walk", err: new Error("no assistant text") }],
  };
  const su = await buildSummaryArtifact(state as never, makeCtx(), makeDeps());
  assert.deepEqual(su.lenses, {
    run: ["economy"],
    failed: ["scenario-walk"],
    skipped: [],
  });
});

test("buildSummaryArtifact populates files_touched with a production-shaped config (BOOP-396)", async () => {
  const calls: string[][] = [];
  const deps = makeDeps({
    execFile: (async (_bin: string, args: string[]) => {
      calls.push(args);
      if (args.includes("--name-only")) {
        return { stdout: "src/lib/a.ts\nsrc/lib/b.go\n", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    }) as never,
  });
  const ctx = loadConfig({
    PR_OWNER: "qubitquilt",
    PR_REPO: "boop",
    PR_NUMBER: "627",
    PR_HEAD_SHA: "0123456789abcdef0123456789abcdef01234567",
    PR_BASE_REF: "main",
    BOOP_GITHUB_TOKEN_PATH: "/fake/github-token",
    BOOP_REPO_DIR: "/work/repo",
  });
  assert.equal("paths" in ctx, false, "production loadConfig does not build ctx.paths");
  assert.equal("diffRange" in ctx, false, "the webhook path supplies no caller-pinned range");

  const su = await buildSummaryArtifact({} as never, ctx, deps);

  assert.deepEqual(su.files_touched, ["src/lib/a.ts", "src/lib/b.go"]);
  const diff = calls.find((args) => args.includes("--name-only"));
  assert.ok(diff, "the summary must read the changed files");
  assert.ok(diff.includes(`main...${ctx.prHeadSha}`), "the range must come from the PR coordinates");
});

test("buildSummaryArtifact degrades when the files-touched read fails", async () => {
  const deps = makeDeps({
    execFile: (async () => {
      throw new Error("git is gone");
    }) as never,
  });
  const su = await buildSummaryArtifact({} as never, makeCtx(), deps);
  // A scope that could not be resolved leaves the field ABSENT. An
  // empty list would claim the PR changed nothing, which is a
  // different fact and the next review would inherit it as true.
  assert.equal(
    Object.prototype.hasOwnProperty.call(su, "files_touched"),
    false,
    "an unresolved scope must not persist an empty files_touched",
  );
  assert.equal(su.verdict, "");
  assert.deepEqual(su.lenses, { run: [], failed: [], skipped: [] });
});

test("buildSummaryArtifact skips the git read without a diff range", async () => {
  const calls: string[] = [];
  const deps = makeDeps({
    execFile: (async (_bin: string, args: string[]) => {
      calls.push(args.join(" "));
      return { stdout: "", stderr: "" };
    }) as never,
  });
  const su = await buildSummaryArtifact(
    {} as never,
    makeCtx({ diffRange: undefined }),
    deps,
  );
  assert.equal(calls.length, 0, "no subprocess without a diff range");
  assert.equal(su.files_touched, undefined);
});

test("buildSummaryArtifact persists an empty list for a measured empty diff", async () => {
  // A PR that changes nothing is a measured fact, told apart from the
  // unresolved scope above by the [] it persists.
  const deps = makeDeps({
    execFile: (async () => ({ stdout: "", stderr: "" })) as never,
  });
  const su = await buildSummaryArtifact({} as never, makeCtx(), deps);
  assert.deepEqual(su.files_touched, []);
});
// --- BOOP-373: the degraded budget reaches the summary --------------------

test("the summary carries the two degraded-budget facts apart", async () => {
  // An operator reads the run's summary, so the two facts have to be
  // there: the budget reset (the store could not be read) and the
  // write that did not land (this pod still holds the count).
  const degraded = await buildSummaryArtifact(
    { retryBudgetDegraded: true } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.equal(degraded.retry_budget_degraded, true);
  assert.equal(degraded.retry_budget_write_failed, undefined);

  const writeFailed = await buildSummaryArtifact(
    { retryBudgetWriteFailed: true } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.equal(writeFailed.retry_budget_write_failed, true);
  assert.equal(writeFailed.retry_budget_degraded, undefined);

  const healthy = await buildSummaryArtifact({} as never, makeCtx(), makeDeps());
  assert.equal(healthy.retry_budget_degraded, undefined);
  assert.equal(healthy.retry_budget_write_failed, undefined);

  // The two facts are independent: one run can set both, because an
  // unreadable store and a later failed write happen in the same pod.
  const both = await buildSummaryArtifact(
    { retryBudgetDegraded: true, retryBudgetWriteFailed: true } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.equal(both.retry_budget_degraded, true);
  assert.equal(both.retry_budget_write_failed, true);
});

test("buildSummaryArtifact includes summary_lint when present on state (BOOP-83)", async () => {
  const lint = {
    hits: 2,
    repaired: 1,
    unrepairable: 1,
    samples: [
      { kind: "empty-code-span" as const, repaired: true, line: 3, text: "(``)", detail: "restored a.go:1" },
      { kind: "empty-parens" as const, repaired: false, line: 5, text: "()", detail: "could not disambiguate" },
    ],
    gaps: ["summary lint: unrepairable empty-parens at line 5 (())"],
  };
  const withLint = await buildSummaryArtifact(
    { summaryLint: lint } as never,
    makeCtx(),
    makeDeps(),
  );
  assert.deepEqual(withLint.summary_lint, lint);

  const withoutLint = await buildSummaryArtifact({} as never, makeCtx(), makeDeps());
  assert.equal("summary_lint" in withoutLint, false);
});
