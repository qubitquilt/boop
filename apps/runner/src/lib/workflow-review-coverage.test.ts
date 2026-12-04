// BOOP-1379: the review publishes the coverage it claims.
//
// The report names the units that ran, the question each one answered,
// the ranges no unit read, and every concern no unit could settle. It
// is computed once per run, rides the narrate prompt, never blocks a
// post, and cannot fire twice.
//
// These cases pin the four properties the ticket names, at the two
// places they live: the narrate stage (the report rides the prompt,
// and it is computed once) and the summary stage (the section is
// published, it cannot fire twice, and it never blocks the post).

import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES } from "./workflow.ts";
import {
  fakeOctokit,
  fakeReview,
  planPathCtx,
  planPathDeps,
  recordingDeps,
} from "./workflow_test_helpers.ts";
import {
  createReadCoverage,
  recordUnits,
  unitsFromPlan,
} from "./reading_coverage.ts";
import { summaryStage } from "./workflow_macro_stages.ts";
import type { Ctx, Deps, PacketResult, Plan, State } from "../types.ts";

const RANGE = { path: "src/billing.ts", start: 1, end: 5 };

const PLAN: Plan = {
  packets: [
    {
      index: 0,
      bundles: ["performance"],
      contracts: ["invoiceSummaries"],
      ranges: [RANGE],
    },
  ],
  coverage: { changedRanges: 1, assignedRanges: 1, complete: true },
  ceiling: 3,
  ceilingExceeded: false,
};

const RESULTS: PacketResult[] = [
  {
    index: 0,
    answer: {
      findings: [],
      verdict: "clear",
      rangesRead: [RANGE],
      unverified: [
        {
          kind: "missing-context",
          question: "Which fixture covers the retry path?",
          path: "src/billing.ts",
          needed: "test/retry_test.ts",
        },
      ],
      nonIssues: [],
    },
    malformed: false,
    failed: false,
    reason: "",
    telemetry: null,
  },
];

function plannedState(): State {
  const coverage = createReadCoverage();
  recordUnits(coverage, unitsFromPlan(PLAN, RESULTS));
  return {
    providerApiKey: "fake",
    plan: PLAN,
    packetResults: RESULTS,
    readCoverage: coverage,
    findings: [],
  };
}

test("the coverage report rides the narrate prompt", async () => {
  let seen: string[] = [];
  const state = plannedState();
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await stage.run(
    planPathCtx(),
    recordingDeps() as never,
    {
      narrate: async (_findings: unknown, narrateCtx: Ctx) => {
        seen = narrateCtx.coverageGaps ?? [];
        return fakeReview();
      },
    } as never,
    state,
  );
  const gaps = seen.join("\n");
  assert.match(gaps, /review coverage:/, "the report rides the prompt as a coverage gap");
  assert.match(gaps, /concern\(s\) no unit could settle/);
  // The report rides the prompt; it is not a second prompt block and
  // not a blocking gate.
  assert.equal(
    seen.filter((g) => g.startsWith("review coverage:")).length,
    1,
    "the report fires once",
  );
  assert.ok(state.review, "the run still produced a review");
});

test("the report is computed once per run", async () => {
  const state = plannedState();
  const stage = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  const run = async (): Promise<void> => {
    await stage.run(
      planPathCtx(),
      recordingDeps() as never,
      { narrate: async () => fakeReview() } as never,
      state,
    );
  };
  await run();
  const first = state.coverageReport;
  assert.ok(first, "the narrate stage computed the report");
  await run();
  assert.equal(
    state.coverageReport,
    first,
    "a second narrate pass reuses the report instead of computing another one",
  );
});

test("the summary publishes the coverage section", async () => {
  const state = plannedState();
  // The report rides the prompt at narrate time; the summary stage
  // publishes it.
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run(
    planPathCtx(),
    recordingDeps() as never,
    { narrate: async () => fakeReview() } as never,
    state,
  );
  state.review = {
    ...state.review!,
    summary: "## TL;DR\nA review.\n\n## Non-Issues (explicitly verified)\n\n- nothing",
  };
  state.octokit = fakeOctokit() as unknown as State["octokit"];
  await summaryStage(planPathCtx(), planPathDeps() as never, {} as never, state);
  const summary = state.review!.summary;
  assert.match(summary, /## Review coverage/);
  assert.match(summary, /performance/, "the section names the unit that ran");
  assert.match(
    summary,
    /Does the work cost what the change makes it cost\?/,
    "the section names the question the unit answered",
  );
  assert.match(summary, /Concerns no unit could settle/);
  assert.match(summary, /Which fixture covers the retry path\?/);
  // The section is beside the findings, not after the praise. The
  // presented form collapses the Non-Issues heading into a <details>
  // summary, so the block is found by its summary line.
  assert.ok(
    summary.indexOf("## Review coverage") < summary.indexOf("Non-Issues (explicitly verified)"),
    "the section sits before the Non-Issues block",
  );
});

test("the coverage section cannot fire twice", async () => {
  const state = plannedState();
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run(
    planPathCtx(),
    recordingDeps() as never,
    { narrate: async () => fakeReview() } as never,
    state,
  );
  state.octokit = fakeOctokit() as unknown as State["octokit"];
  await summaryStage(planPathCtx(), planPathDeps() as never, {} as never, state);
  await summaryStage(planPathCtx(), planPathDeps() as never, {} as never, state);
  const summary = state.review!.summary;
  assert.equal(
    summary.split("## Review coverage").length - 1,
    1,
    "a retried summary stage does not stack a second coverage section",
  );
  assert.equal(
    summary.split("Which fixture covers the retry path?").length - 1,
    1,
    "a retried summary stage does not repeat the report's facts",
  );
});

test("a fallback run says the fallback ran and claims no coverage", async () => {
  const state: State = {
    providerApiKey: "fake",
    findings: [],
    planFallback: {
      stage: "survey",
      reason: "the survey named no contract card",
    },
  };
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run(
    planPathCtx(),
    recordingDeps() as never,
    { narrate: async () => fakeReview() } as never,
    state,
  );
  state.octokit = fakeOctokit() as unknown as State["octokit"];
  await summaryStage(planPathCtx(), planPathDeps() as never, {} as never, state);
  const summary = state.review!.summary;
  assert.match(summary, /## Review coverage/);
  assert.match(summary, /could not be produced/);
  assert.match(summary, /the survey named no contract card/);
  assert.match(summary, /claims no covered range/);
  // The run was not blocked: the review still posted.
  assert.ok(state.summaryCommentId, "the summary comment posted");
});

test("the coverage section's ranges survive the inline-only placement check", async () => {
  const { dropUnreferencedPathLineRefs } = await import("./github/comments.ts");
  const body = [
    "## TL;DR",
    "A review.",
    "",
    "## Review coverage",
    "",
    "- `performance`: no answer. The contracts it carried were not reviewed.",
    "- `src/ledger.ts:20-30`",
    "",
    "## Non-Issues (explicitly verified)",
    "",
    "- nothing",
  ].join("\n");
  const stripped = dropUnreferencedPathLineRefs(body, new Set<string>());
  assert.match(
    stripped,
    /src\/ledger\.ts:20-30/,
    "the runner-owned coverage section keeps its ranges",
  );
});

test("the summary lint leaves the coverage section's own words alone", async () => {
  const { lintSummary } = await import("./summary_lint.ts");
  // A concern's question is the packet's own words. A question that
  // names a finding id must not be rewritten by the orphan-id repair:
  // the section is runner-owned, and the repair is for narrator prose.
  const body = [
    "## TL;DR",
    "A review.",
    "",
    "## Review coverage",
    "",
    "- (missing-context) at `src/billing.ts:12`: Does the O2 rule still hold?",
  ].join("\n");
  const result = lintSummary(body, { findings: [], inlineKeys: new Set<string>() });
  assert.match(
    result.summary,
    /Does the O2 rule still hold\?/,
    "the coverage section's text survives the lint",
  );
});

test("the coverage report rides the artifact", async () => {
  const { buildSummaryArtifact } = await import("./summary_artifact.ts");
  const state = plannedState();
  const narrate = REVIEW_SUB_STAGES.find((s) => s.id === "narrate")!;
  await narrate.run(
    planPathCtx(),
    recordingDeps() as never,
    { narrate: async () => fakeReview() } as never,
    state,
  );
  const artifact = await buildSummaryArtifact(
    state,
    planPathCtx(),
    recordingDeps() as never as Deps,
  );
  assert.ok(artifact.coverage_report, "the artifact carries the report");
  assert.equal(artifact.coverage_report!.units.length, 1);
  assert.equal(artifact.coverage_report!.unverified.length, 1);
});
