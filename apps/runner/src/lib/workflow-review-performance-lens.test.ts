import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import { parseReviewOutput } from "./openrouter.ts";
import { recordingDeps, fakeCtx } from "./workflow_test_helpers.ts";

// BOOP-469: the performance concern reaches the review, and a seeded
// cost defect — a per-item query inside a loop over the query's own
// result, the N+1 shape — survives the real pipeline into the review.
//
// The concern reaches the review through the performance bundle
// (BOOP-1369): the assignment picks the bundle per contract, the plan
// gives the contract's ranges to that bundle's packet, and the
// packet's lens reads them. The PR-type pools that used to carry the
// lens are the legacy mechanism; the bundle is the one the plan uses.
//
// Only model calls are scripted, the same seam every workflow test
// uses: the survey's cards, the assignment's bundle, the packet's
// answer, the validator's verdicts, and the narrator's draft.
// Everything between them — the plan's partition, the packet dispatch,
// gather, kill-filter, the meta-review loop, the narrator's input
// preparation, anchoring and reconciliation — runs for real.
//
// The narrator draft is scripted text, so the posted-summary assertions
// check that the draft survives the real anchoring pass (the snippet
// resolves against the real diff, `unanchoredInlineCount` stays 0) and
// names the fixture line. They do not judge the draft's prose, which is
// model output.

const N_PLUS_ONE_DIFF = [
  "diff --git a/src/billing.ts b/src/billing.ts",
  "--- a/src/billing.ts",
  "+++ b/src/billing.ts",
  "@@ -1,4 +1,11 @@",
  " import { db } from \"./db\";",
  " ",
  " export async function invoiceSummaries(orgId: string) {",
  "-  return db.invoice.findMany({ where: { orgId } });",
  "+  const invoices = await db.invoice.findMany({ where: { orgId } });",
  "+  const summaries = [];",
  "+  for (const invoice of invoices) {",
  "+    const items = await db.invoiceItem.findMany({ where: { invoiceId: invoice.id } });",
  "+    summaries.push({ invoice, total: items.reduce((s, i) => s + i.amount, 0) });",
  "+  }",
  "+  return summaries;",
  " }",
].join("\n");

// Line 7 of the post-diff file is the per-item query inside the loop
// over `invoices` (the query's own result). The finding anchors there.
const COST_DEFECT_LINE = 7;
const COST_DEFECT_LOCATION = `src/billing.ts:${COST_DEFECT_LINE}`;

const NARRATOR_BLOCK = [
  "=== SUMMARY ===",
  "## TL;DR",
  "This PR adds per-invoice summaries for an organization. The new loop",
  "issues one invoiceItem query per invoice, so the query count grows",
  "with the organization's invoice count; that is the one area to fix",
  "before merge.",
  "",
  "## Findings",
  "",
  "| ID | Tier | File : Line | Summary |",
  "|----|------|-------------|---------|",
  `| B1 | Blocking | \`${COST_DEFECT_LOCATION}\` | Per-item query in a loop (N+1) |`,
  "",
  "=== INLINE COMMENTS ===",
  '{"id":"B1","path":"src/billing.ts","existing_code":"const items = await db.invoiceItem.findMany({ where: { invoiceId: invoice.id } });","body":"This query runs once per invoice. Fetch the items in one query keyed on the collected invoice ids."}',
  "=== CONFIDENCE ===",
  "high",
  "=== END ===",
].join("\n");

const COST_FINDING = {
  id: "B-1",
  expert: "performance",
  severity: "blocking" as const,
  title: "Per-item query inside a loop over the invoice list (N+1)",
  body:
    "invoiceSummaries queries invoiceItem once per invoice. The invoice " +
    "list is the query's own result and grows with the org, so a " +
    "200-invoice org now issues 201 queries. Fetch the items in one query " +
    "keyed on the collected invoice ids.",
  path: "src/billing.ts",
  line: COST_DEFECT_LINE,
};

// The contract the survey names, and the concern bundle the
// assignment picks for it.
const CARD = {
  contract: "invoiceSummaries",
  kind: "behavior" as const,
  files: ["src/billing.ts"],
  callers: [],
  workflow: "billing",
  change: "the summary is built per invoice",
  ranges: [{ path: "src/billing.ts", start: 1, end: 11 }],
};

// reviewFixture runs the whole review sub-workflow for one validator
// verdict. It returns the final state plus the finding list the real
// prepareNarrateReview handed to the narrator draft.
async function reviewFixture(
  verdict: "confirmed" | "rejected",
): Promise<{
  state: Record<string, unknown>;
  narrated: Array<{ path?: string; line?: number }>;
}> {
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) => {
      if (cmd !== "git") return { stdout: "", exitCode: 0 };
      if (args.includes("--name-only")) {
        return { stdout: "src/billing.ts\n", exitCode: 0 };
      }
      if (args.includes("--unified=0")) return { stdout: N_PLUS_ONE_DIFF, exitCode: 0 };
      return { stdout: N_PLUS_ONE_DIFF, exitCode: 0 };
    },
    fs: {
      readFile: async () =>
        'import { db } from "./db";\n\nexport async function invoiceSummaries(orgId: string) {\n',
    },
  });
  const narrated: Array<{ path?: string; line?: number }> = [];
  const overrides = {
    runContractSurvey: async () => ({
      cards: [CARD],
      telemetry: null,
      rejected: [],
    }),
    runBundleAssignment: async () => ({
      assignments: [
        {
          contract: CARD.contract,
          kind: CARD.kind,
          bundles: ["performance"],
          selected: "performance",
          degraded: false,
        },
      ],
      degraded: false,
    }),
    runPackets: async () => ({
      packets: [
        {
          index: 0,
          answer: {
            findings: [COST_FINDING],
            verdict: "concerns" as const,
            rangesRead: [{ path: "src/billing.ts", start: 1, end: 11 }],
            unverified: [],
            nonIssues: [],
          },
          malformed: false,
          failed: false,
          reason: "",
          telemetry: null,
        },
      ],
      findings: [COST_FINDING],
      failed: [],
      telemetry: [],
    }),
    validateFindings: async () => [
      {
        id: COST_FINDING.id,
        verdict,
        reason: verdict === "confirmed" ? "stands" : "no per-item cost shown",
      },
    ],
    narrate: async (findings: Array<{ path?: string; line?: number }>) => {
      narrated.push(...findings);
      return parseReviewOutput(NARRATOR_BLOCK);
    },
  };
  const state: Record<string, unknown> = { providerApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx, paths: { repoDir: "/work/repo" } },
    deps,
    overrides as never,
    state as never,
  );
  return { state, narrated };
}

test("BOOP-469: the performance bundle's packet reviews the cost defect and it reaches the review", async () => {
  const { state, narrated } = await reviewFixture("confirmed");

  // Reachability: the performance concern is the packet's bundle, so
  // the performance lens is the one that reads the range.
  const plan = state.plan as { packets: Array<{ bundles: string[] }> };
  assert.ok(plan, "the review produced a plan");
  assert.deepEqual(plan.packets[0]!.bundles, ["performance"]);

  // The cost defect survives the real gather, kill-filter and
  // meta-review anchored to the per-item query.
  const findings = state.findings as Array<{ path?: string; line?: number }>;
  assert.ok(
    findings.some(
      (f) => f.path === "src/billing.ts" && f.line === COST_DEFECT_LINE,
    ),
    `the cost finding must survive verification at ${COST_DEFECT_LOCATION}; got ${JSON.stringify(findings)}`,
  );

  // The real narrator preparation routed it into the draft input.
  assert.ok(
    narrated.some(
      (f) => f.path === "src/billing.ts" && f.line === COST_DEFECT_LINE,
    ),
    `the narrator must receive the cost finding; got ${JSON.stringify(narrated)}`,
  );

  // The posted review carries it. The anchoring assertion is
  // pipeline output: a snippet the real resolver could not place
  // would fold and raise unanchoredInlineCount.
  const review = state.review as {
    summary: string;
    inlineComments: Array<{ path: string; line: number }>;
  };
  assert.ok(review, "state.review must be set by the narrate stage");
  assert.match(
    review.summary,
    new RegExp(`${COST_DEFECT_LOCATION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`),
    "the N+1 row must post",
  );
  assert.equal(state.unanchoredInlineCount, 0, "the draft snippet must resolve");
  assert.ok(
    review.inlineComments.some(
      (c) => c.path === "src/billing.ts" && c.line === COST_DEFECT_LINE,
    ),
    "the N+1 inline comment must anchor at the per-item query",
  );
});

test("BOOP-469: a rejected verdict drops the N+1 finding before narration", async () => {
  // The confirmed pass above proves the finding survives a keep
  // verdict. This case proves the verdict is actually applied: the
  // real meta-review loop moves a rejected finding to the rejected
  // ledger, so it never reaches the narrator.
  const { state, narrated } = await reviewFixture("rejected");
  const findings = state.findings as Array<{ id?: string }>;
  assert.equal(
    findings.some((f) => f.id === COST_FINDING.id),
    false,
    "a rejected finding must not stay in the kept set",
  );
  const rejected = state.rejectedFindings as Array<{ id?: string }>;
  assert.ok(
    rejected.some((f) => f.id === COST_FINDING.id),
    `the rejected ledger must carry the finding; got ${JSON.stringify(rejected)}`,
  );
  assert.equal(narrated.length, 0, "a rejected finding must not reach the narrator");
});
